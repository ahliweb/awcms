/**
 * validate-env.ts — `bun run config:validate`.
 *
 * Validasi kontrak environment fondasi AWCMS sebelum boot/deploy. Membaca
 * `process.env` (default) atau file env eksplisit (`--file <path>`), lalu
 * memeriksa: variabel required hadir & tak kosong, variabel bertipe punya
 * format benar (int > 0, boolean `true`/`false`, URL postgres/http), dan
 * aturan khusus produksi (cookie secure, secret bukan placeholder, URL
 * https). Tanpa I/O database/network — murni memeriksa nilai env.
 *
 * Versi ramping yang disesuaikan untuk env fondasi repo ini; kontrak per
 * modul ERP ditambahkan seiring modulnya dibangun (bandingkan pola agregasi
 * per-modul di awcms-mini `scripts/validate-env.ts`).
 */
import { readFile } from "node:fs/promises";

import {
  currentVcpuCount,
  describeAppProcessCountProblem,
  effectiveInstanceCount,
  parseAppProcessCount
} from "../src/lib/server/app-process-count";
import { parseShutdownTimeoutMs } from "../src/lib/server/graceful-shutdown";
import { describeIdempotencySecretProblem } from "../src/lib/security/idempotency-hmac";
import {
  isDeclaredAppUrl,
  resolveChannelSecretsRing
} from "../src/modules/channel-accounts/domain/channel-accounts-config";
import {
  MAILKETING_V2_UNVERIFIED_WARNING,
  isMailketingTokenHeaderSafe,
  isMailketingV2Verified,
  resolveMailketingV2BaseUrl
} from "../src/modules/email/domain/mailketing-v2-contract";
import {
  RETIRED_SINGLE_RING_REASON,
  isRetiredSingleRingSet,
  resolveWebsiteEngagementEncryptionRingUnchecked,
  resolveWebsiteEngagementHashRingUnchecked,
  resolveWebsiteEngagementLegacyHashKeysUnchecked,
  websiteEngagementRingConflicts
} from "../src/modules/website-engagement/domain/engagement-config";
import {
  crmLeadsRingsShareAKey,
  resolveCrmLeadsEncryptionRingUnchecked,
  resolveCrmLeadsHashRingUnchecked
} from "../src/modules/crm-leads/domain/crm-leads-config";
import { readPayrollAddendumFromEnv } from "../src/modules/_shared/payroll-dpia-addendum-gate";
import { checkPayrollAddendumArtifact } from "./lib/payroll-addendum-artifact";
import { resolveTelegramEngagementRing } from "../src/modules/telegram-engagement/domain/telegram-engagement-config";
import { parseFcmCredentialsBase64 } from "../src/modules/push-delivery/domain/fcm-credentials";
import { resolvePushAuthSecretRing } from "../src/modules/push-delivery/domain/push-auth-secret";
import {
  resolvePushPayloadFormat,
  resolvePushPublicOrigin
} from "../src/modules/push-delivery/domain/push-payload-format";
import { parseVapidConfig } from "../src/modules/push-delivery/domain/vapid-config";
import { parseRecipientHashKeys } from "../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import {
  isValidTelegramBotToken,
  isValidTelegramWebhookSecret,
  resolveTelegramBotUsername,
  resolveTelegramEncryptionRingUnchecked,
  resolveTelegramHashRingUnchecked,
  telegramRingsShareAKey
} from "../src/modules/telegram-delivery/domain/telegram-config";

type EnvBag = Record<string, string | undefined>;

type Rule = {
  name: string;
  required: boolean;
  type: "string" | "int" | "bool" | "url-postgres" | "url-http" | "enum";
  values?: readonly string[];
  min?: number;
  /** Rahasia yang tak boleh bernilai placeholder di produksi. */
  secret?: boolean;
};

const BOOL_VALUES = ["true", "false"] as const;

const RULES: readonly Rule[] = [
  {
    // `staging` DIHAPUS oleh ADR-0083 (diamandemen 11 Agustus 2026) bersama
    // profil deployment-nya di `_shared/module-contract.ts`. Menyisakannya di
    // sini akan membuat gerbang ini MENERIMA `APP_ENV=staging` untuk sebuah
    // environment yang tidak ada — persis kegagalan yang ADR itu tutup: sebuah
    // nama environment yang berhenti menandakan apa pun lebih buruk daripada
    // nama yang hilang, karena pembaca `APP_ENV` berikutnya akan yakin dan
    // salah. `test` BUKAN profil deployment dan tetap tinggal: ia dipakai
    // harness (mis. drill DR/performa yang menolak `production`), dan tidak
    // pernah menamai sebuah deployment.
    name: "APP_ENV",
    required: true,
    type: "enum",
    values: ["development", "test", "production"]
  },
  { name: "APP_URL", required: true, type: "url-http" },
  {
    name: "LOG_LEVEL",
    required: false,
    type: "enum",
    // `warning` is the level the logger implements; `warn` is accepted as an
    // alias it canonicalises. Finding D3: this list used to hold `warn` and NOT
    // `warning`, so the only spelling that validated was the one that matched
    // no level and silently fell back to `info`, and the spelling that worked
    // was rejected. There was no value that both passed and worked.
    values: ["debug", "info", "warning", "warn", "error"]
  },
  { name: "AUDIT_LOG_RETENTION_DAYS", required: false, type: "int", min: 1 },

  { name: "DATABASE_URL", required: true, type: "url-postgres" },
  { name: "DATABASE_POOL_MAX", required: false, type: "int", min: 1 },
  {
    name: "DATABASE_STATEMENT_TIMEOUT_MS",
    required: false,
    type: "int",
    min: 0
  },
  { name: "DATABASE_PGBOUNCER", required: false, type: "bool" },
  { name: "WORKER_DATABASE_URL", required: false, type: "url-postgres" },
  { name: "SETUP_DATABASE_URL", required: false, type: "url-postgres" },

  { name: "AUTH_SESSION_TTL_MIN", required: false, type: "int", min: 1 },
  { name: "AUTH_COOKIE_SECURE", required: false, type: "bool" },
  { name: "AUTH_LOGIN_MAX_ATTEMPTS", required: false, type: "int", min: 1 },
  { name: "AUTH_LOGIN_RATE_LIMIT_MAX", required: false, type: "int", min: 1 },
  {
    name: "AUTH_LOGIN_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },
  { name: "AUTH_SOURCE_RATE_LIMIT_MAX", required: false, type: "int", min: 1 },
  {
    name: "AUTH_SOURCE_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },
  { name: "SETUP_RATE_LIMIT_MAX", required: false, type: "int", min: 1 },
  { name: "SETUP_RATE_LIMIT_WINDOW_SEC", required: false, type: "int", min: 1 },
  { name: "APP_INSTANCE_COUNT", required: false, type: "int", min: 1 },
  // Processes per node inside one container (#1502, ADR-0172). The shape and the
  // vCPU cap are checked by the cross-rule below via `parseAppProcessCount`, the
  // same function the entrypoint calls at boot, so the two cannot disagree.
  { name: "APP_PROCESS_COUNT", required: false, type: "string" },
  // Hard timeout of the drain (#1505, ADR-0172); bounds checked by the cross-rule below.
  { name: "APP_SHUTDOWN_TIMEOUT_MS", required: false, type: "string" },
  { name: "TRUSTED_PROXY_ENABLED", required: false, type: "bool" },
  { name: "TRUSTED_PROXY_HOP_COUNT", required: false, type: "int", min: 1 },
  {
    name: "AUTH_IP_HASH_SECRET",
    required: false,
    type: "string",
    secret: true
  },
  // Keys the HMAC of the idempotency request hash (ADR-0129 amendment 1).
  // Required in production by the cross-rule below; the runtime fails closed too.
  {
    name: "IDEMPOTENCY_HMAC_SECRET",
    required: false,
    type: "string",
    secret: true
  },

  { name: "AUTH_MFA_ENABLED", required: false, type: "bool" },
  {
    name: "AUTH_MFA_SECRET_ENCRYPTION_KEY",
    required: false,
    type: "string",
    secret: true
  },
  { name: "AUTH_MFA_TOTP_ISSUER", required: false, type: "string" },
  { name: "AUTH_MFA_TOTP_PERIOD_SEC", required: false, type: "int", min: 1 },
  {
    name: "AUTH_MFA_TOTP_DIGITS",
    required: false,
    type: "enum",
    values: ["6", "8"]
  },
  { name: "AUTH_MFA_TOTP_WINDOW_STEPS", required: false, type: "int", min: 0 },
  { name: "AUTH_MFA_CHALLENGE_TTL_SEC", required: false, type: "int", min: 1 },
  { name: "AUTH_MFA_STEPUP_TTL_SEC", required: false, type: "int", min: 1 },
  {
    name: "AUTH_MFA_MAX_VERIFY_ATTEMPTS",
    required: false,
    type: "int",
    min: 1
  },
  { name: "AUTH_MFA_LOCKOUT_MINUTES", required: false, type: "int", min: 1 },
  { name: "AUTH_MFA_RATE_LIMIT_MAX", required: false, type: "int", min: 1 },
  {
    name: "AUTH_MFA_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },

  { name: "AUTH_SSO_ENABLED", required: false, type: "bool" },
  {
    name: "AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "AUTH_SSO_DISCOVERY_TIMEOUT_MS",
    required: false,
    type: "int",
    min: 1
  },
  { name: "AUTH_SSO_MAX_RESPONSE_BYTES", required: false, type: "int", min: 1 },
  {
    name: "AUTH_SSO_MAX_PROVIDERS_PER_TENANT",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "AUTH_SSO_OAUTH_REQUEST_TTL_SEC",
    required: false,
    type: "int",
    min: 1
  },
  { name: "AUTH_SSO_ALLOW_INSECURE_HOSTS", required: false, type: "string" },

  // Password recovery (Wave 2 delta auth). All optional: the flow ships on with
  // safe defaults, because a recovery path that has to be switched on is a
  // recovery path that is off when it is needed.
  //
  // `AUTH_URL_PARAM_ENCRYPTION_KEY` is the one exception to "optional means
  // cosmetic": unset, the emailed link carries plain `?token=…&tenantId=…`;
  // set (32 bytes base64, `openssl rand -base64 32`, SEPARATE from MFA's and
  // SSO's), both are sealed into one opaque `?p=` value. Either way the token
  // itself is a 256-bit CSPRNG value — this is defense-in-depth, not the
  // primary control, which is why an invalid key degrades to plain params
  // instead of failing closed.
  {
    name: "AUTH_PASSWORD_RESET_TOKEN_TTL_MIN",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "AUTH_PASSWORD_RESET_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "AUTH_PASSWORD_RESET_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },
  // Public self-registration (Wave 2 delta auth). Off by default; the two rate
  // limit knobs apply to the public submit endpoint only.
  { name: "AUTH_SELF_REGISTRATION_ENABLED", required: false, type: "bool" },
  {
    name: "AUTH_SELF_REGISTRATION_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "AUTH_SELF_REGISTRATION_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "AUTH_URL_PARAM_ENCRYPTION_KEY",
    required: false,
    type: "string",
    secret: true
  },

  // Full-online deployment-profile gate + Cloudflare Turnstile (Issue #186).
  // All optional/off by default so every LAN/offline deployment passes with
  // none of them set. `TURNSTILE_SITE_KEY` is public (embedded in the widget),
  // so it is NOT marked `secret`; only `TURNSTILE_SECRET_KEY` is.
  { name: "AUTH_ONLINE_SECURITY_ENABLED", required: false, type: "bool" },
  {
    name: "AUTH_ONLINE_SECURITY_PROFILE",
    required: false,
    type: "enum",
    values: ["disabled", "full_online"]
  },
  { name: "TURNSTILE_ENABLED", required: false, type: "bool" },
  { name: "TURNSTILE_SITE_KEY", required: false, type: "string" },
  {
    name: "TURNSTILE_SECRET_KEY",
    required: false,
    type: "string",
    secret: true
  },
  { name: "TURNSTILE_EXPECTED_HOSTNAME", required: false, type: "string" },
  {
    name: "TURNSTILE_VERIFY_TIMEOUT_MS",
    required: false,
    type: "int",
    min: 1
  },
  { name: "TURNSTILE_MAX_TOKEN_AGE_SEC", required: false, type: "int", min: 1 },
  {
    name: "TURNSTILE_MAX_RESPONSE_BYTES",
    required: false,
    type: "int",
    min: 1
  },

  { name: "AWCMS_SYNC_ENABLED", required: false, type: "bool" },
  {
    name: "AWCMS_SYNC_HMAC_SECRET",
    required: false,
    type: "string",
    secret: true
  },
  { name: "AWCMS_SYNC_MAX_SKEW_SEC", required: false, type: "int", min: 1 },
  { name: "SYNC_HMAC_ALLOW_LEGACY", required: false, type: "bool" },

  {
    name: "STORAGE_DRIVER",
    required: false,
    type: "enum",
    values: ["local", "r2", "s3"]
  },
  { name: "LOCAL_STORAGE_PATH", required: false, type: "string" },
  { name: "R2_ENABLED", required: false, type: "bool" },

  { name: "EMAIL_ENABLED", required: false, type: "bool" },
  { name: "EMAIL_FROM_NAME", required: false, type: "string" },
  { name: "EMAIL_SEND_TIMEOUT_MS", required: false, type: "int", min: 1 },
  { name: "EMAIL_SEND_MAX_RETRIES", required: false, type: "int", min: 0 },
  // Issue #1159 (ADR-0151 §1). Unset = v1; anything else but v1/v2 is an error.
  { name: "EMAIL_MAILKETING_V2_VERIFIED", required: false, type: "bool" },
  {
    name: "EMAIL_MAILKETING_API_VERSION",
    required: false,
    type: "enum",
    values: ["v1", "v2"]
  },
  // Issue #1159 (ADR-0151 Q12). Unset = x-api-token; anything else is an error.
  {
    name: "EMAIL_MAILKETING_V2_AUTH_SCHEME",
    required: false,
    type: "enum",
    values: ["x-api-token", "bearer"]
  },

  // Installable admin (Issue #1105). Optional branding of the Home Screen app;
  // the manifest falls back to defaults on an empty or invalid value.
  { name: "PWA_APP_NAME", required: false, type: "string" },
  { name: "PWA_APP_SHORT_NAME", required: false, type: "string" },
  { name: "PWA_THEME_COLOR", required: false, type: "string" },
  { name: "PWA_BACKGROUND_COLOR", required: false, type: "string" },
  { name: "PWA_ICON_192_PATH", required: false, type: "string" },
  { name: "PWA_ICON_512_PATH", required: false, type: "string" },
  { name: "PWA_ICON_MASKABLE_512_PATH", required: false, type: "string" },
  { name: "PWA_APPLE_TOUCH_ICON_PATH", required: false, type: "string" },

  // Deployment product identity (Issue #1352). All optional; unset = "AWCMS".
  // Invalid values fall back to the default (src/lib/product-identity.ts).
  { name: "PRODUCT_NAME", required: false, type: "string" },
  { name: "PRODUCT_WORDMARK", required: false, type: "string" },
  { name: "PRODUCT_VERSION", required: false, type: "string" },
  { name: "PRODUCT_FRONT_DOOR_PATH", required: false, type: "string" },

  // push_delivery (ADR-0074, epic #463). Off by default; off means the
  // dispatcher claims nothing at all. `PUSH_PROVIDER` is an enum listing only
  // the adapters that EXIST — `fcm`/`web_push` join it in Issue #466, and
  // listing them early would let a deployment pass validation here and then
  // fail at resolve time, which is the worst place to learn it.
  // Issue #1171, ADR-0154 section 5 — realtime progress stream caps and the
  // slow-consumer threshold. Optional; unset means the conservative default in
  // `_shared/sse-progress.ts`. The caps are PER INSTANCE.
  {
    name: "REALTIME_SSE_MAX_CONNECTIONS_PER_ACTOR",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "REALTIME_SSE_MAX_CONNECTIONS_PER_TENANT",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "REALTIME_SSE_MAX_CONNECTIONS_PER_INSTANCE",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "REALTIME_SSE_SLOW_CONSUMER_BYTES",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "REALTIME_SSE_SLOW_CONSUMER_GRACE_MS",
    required: false,
    type: "int",
    min: 1
  },
  // Issue #1171, ADR-0154 section 2 and 7: the LISTEN/NOTIFY wake-up hint.
  // Default on; not attempted under DATABASE_PGBOUNCER=true.
  { name: "REALTIME_WAKE_HINT_ENABLED", required: false, type: "bool" },
  // Optional DIRECT connection for the wake listener (a session LISTEN does not
  // survive PgBouncer transaction pooling). The application role, never a
  // privileged one: the listener refuses SUPERUSER/BYPASSRLS at connect.
  {
    name: "REALTIME_LISTEN_DATABASE_URL",
    required: false,
    type: "url-postgres",
    secret: true
  },
  { name: "PUSH_ENABLED", required: false, type: "bool" },
  {
    name: "PUSH_PROVIDER",
    required: false,
    type: "enum",
    values: ["log", "fcm", "web_push"]
  },
  {
    name: "PUSH_PAYLOAD_FORMAT",
    required: false,
    type: "enum",
    values: ["legacy", "declarative"]
  },
  { name: "PUSH_SEND_MAX_RETRIES", required: false, type: "int", min: 0 },
  { name: "PUSH_SEND_TIMEOUT_MS", required: false, type: "int", min: 1 },
  { name: "PUSH_FCM_CREDENTIALS_BASE64", required: false, type: "string" },
  {
    name: "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  { name: "PUSH_VAPID_PUBLIC_KEY", required: false, type: "string" },
  { name: "PUSH_VAPID_PRIVATE_KEY", required: false, type: "string" },
  { name: "PUSH_VAPID_SUBJECT", required: false, type: "string" },

  // whatsapp_delivery (ADR-0133, Issue #963). Off by default; off means enqueue
  // answers `refused: DISABLED` and the dispatcher claims nothing. Credentials
  // are per DEPLOYMENT, never per tenant. `WHATSAPP_PROVIDER` lists only the
  // adapters that exist.
  { name: "WHATSAPP_ENABLED", required: false, type: "bool" },
  {
    name: "WHATSAPP_PROVIDER",
    required: false,
    type: "enum",
    values: ["log", "fonnte", "meta"]
  },
  { name: "WHATSAPP_SEND_MAX_RETRIES", required: false, type: "int", min: 0 },
  { name: "WHATSAPP_SEND_TIMEOUT_MS", required: false, type: "int", min: 1 },
  {
    name: "WHATSAPP_RATE_PER_RECIPIENT_PER_HOUR",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "WHATSAPP_RATE_PER_TENANT_PER_HOUR",
    required: false,
    type: "int",
    min: 1
  },
  { name: "WHATSAPP_DEFAULT_COUNTRY_CODE", required: false, type: "string" },
  // Per-SENDER caps for tenant-owned senders (Issue #1141), counted at dispatch.
  {
    name: "WHATSAPP_SENDER_RATE_PER_HOUR",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "WHATSAPP_SENDER_RATE_PER_DAY",
    required: false,
    type: "int",
    min: 1
  },
  // Rows sent before a tenant-owned sender is re-validated mid-pass (Issue #1231 L1).
  {
    name: "WHATSAPP_SENDER_REVALIDATE_EVERY_ROWS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "WHATSAPP_RATE_SECURITY_PER_RECIPIENT_PER_HOUR",
    required: false,
    type: "int",
    min: 1
  },
  // Secret key ring (`keyId:base64` pairs, first writes, all read) for the
  // recipient hash that consent, suppression and rate limits key on. No default.
  {
    name: "WHATSAPP_RECIPIENT_HASH_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  { name: "WHATSAPP_FONNTE_TOKEN", required: false, type: "string" },
  { name: "WHATSAPP_META_ACCESS_TOKEN", required: false, type: "string" },
  { name: "WHATSAPP_META_PHONE_NUMBER_ID", required: false, type: "string" },
  { name: "WHATSAPP_META_API_VERSION", required: false, type: "string" },
  // StarSender (UNOFFICIAL WhatsApp gateway, Issue #1142, ADR-0148 section 7).
  // Off by default; only the exact value `true` enables the adapter. Enabling it
  // is necessary and not sufficient to send: a device must be attested, the
  // tenant must hold an active risk acknowledgement of the current approved text,
  // and the capability needs evidence.
  { name: "WHATSAPP_STARSENDER_ENABLED", required: false, type: "bool" },

  // channel_accounts (ADR-0148, Issue #1140). Off by default; off means every
  // route answers 503 after authorization. The ring encrypts every tenant's
  // provider credentials and is a secret, never echoed.
  { name: "CHANNEL_ACCOUNTS_ENABLED", required: false, type: "bool" },
  {
    name: "CHANNEL_SECRETS_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },

  // social_publishing (Issue #1145, ADR-0157). Deployment switch, OFF by default:
  // with it unset the composition roots keep blog_content's no-op adapter, every
  // route answers 503 after authorization and the dispatcher claims nothing. It
  // needs CHANNEL_ACCOUNTS_ENABLED (checked below): an account registry that is
  // off refuses every account, so nothing could publish.
  { name: "SOCIAL_PUBLISHING_ENABLED", required: false, type: "bool" },
  {
    name: "SOCIAL_PUBLISHING_FACEBOOK_ENABLED",
    required: false,
    type: "bool"
  },
  {
    name: "SOCIAL_PUBLISHING_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  // The sender-verify job's own login (Issue #1479). Read by the job only.
  {
    name: "EMAIL_SENDERS_VERIFY_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  // Advisory SPF/DKIM/DMARC evidence of tenant senders (Issue #1479).
  { name: "EMAIL_SENDER_DNS_EVIDENCE_ENABLED", required: false, type: "bool" },
  { name: "EMAIL_SENDER_DKIM_SELECTORS", required: false, type: "string" },
  // ADR-0174 slice S2: the token-exchange job's own login (role
  // awcms_social_token) and the Facebook exchange switch (default off, refused
  // in production until Meta app review, Q10). The Meta app id is public; the
  // app SECRET is deliberately not a rule here: config:validate refuses it in
  // this (the web application's) environment, see below.
  {
    name: "SOCIAL_TOKEN_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  {
    name: "SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED",
    required: false,
    type: "bool"
  },
  { name: "SOCIAL_META_APP_ID", required: false, type: "string" },
  // The scheduled payroll catalog check (Issue #1095). Read by the job only.
  {
    name: "PAYROLL_CATALOG_AUDIT_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },

  // crm_leads (ADR-0153, Issue #1166). Deployment switch, OFF by default: every
  // route answers 503 after authorization. TWO secret rings (ADR-0137 section
  // 3): one encrypts every lead contact point, the other keys every per-tenant
  // contact-point hash; never echoed. Absent means intake with contact points
  // and lookup fail closed; present they are validated below.
  { name: "CRM_LEADS_ENABLED", required: false, type: "bool" },
  {
    name: "CRM_LEADS_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "CRM_LEADS_HASH_KEYS",
    required: false,
    type: "string",
    secret: true
  },

  // website_engagement (ADR-0155, Issue #1153). No deployment switch: the module
  // is inert until a tenant creates a source. TWO secret rings (ADR-0137 section
  // 3, Issue #1262): one encrypts every submission's contact details, the other
  // keys every source-token and identifier hash; never echoed. Absent means the
  // public intake and source creation fail closed; present they are validated
  // below. The LEGACY hash keys are verify-only, for source tokens hashed under
  // the retired single ring, and are removed once `security:readiness` shows no
  // source left on them. `WEBSITE_ENGAGEMENT_KEYS` is that retired single ring:
  // still declared so a stale value is REFUSED by name instead of ignored.
  {
    name: "WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "WEBSITE_ENGAGEMENT_HASH_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "WEBSITE_ENGAGEMENT_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "WEBSITE_ENGAGEMENT_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "WEBSITE_ENGAGEMENT_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "WEBSITE_ENGAGEMENT_SOURCE_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "WEBSITE_ENGAGEMENT_INTERACTION_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "WEBSITE_ENGAGEMENT_SOURCE_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },

  // telegram_engagement (ADR-0152, Issue #1156): CUSTOMER bots, separate from
  // telegram_delivery. Off by default; the ring is a secret and never echoed.
  { name: "TELEGRAM_ENGAGEMENT_ENABLED", required: false, type: "bool" },
  {
    name: "TELEGRAM_ENGAGEMENT_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "TELEGRAM_ENGAGEMENT_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  {
    name: "TELEGRAM_ENGAGEMENT_DAILY_CAP",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_ENGAGEMENT_WEBHOOK_RATE_PER_MINUTE",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_ENGAGEMENT_ENDPOINT_RATE_PER_MINUTE",
    required: false,
    type: "int",
    min: 1
  },

  // telegram_delivery (ADR-0140, Issue #965). Off by default; off means enqueue
  // answers `refused: DISABLED`, the webhook answers 404 and the dispatcher claims
  // nothing. ONE bot per DEPLOYMENT (never per tenant). The token, the webhook
  // secret and both key rings are secrets and are never echoed.
  { name: "TELEGRAM_ENABLED", required: false, type: "bool" },
  {
    name: "TELEGRAM_BOT_TOKEN",
    required: false,
    type: "string",
    secret: true
  },
  { name: "TELEGRAM_BOT_USERNAME", required: false, type: "string" },
  {
    name: "TELEGRAM_WEBHOOK_SECRET",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "TELEGRAM_CHAT_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "TELEGRAM_CHAT_HASH_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  { name: "TELEGRAM_SEND_MAX_RETRIES", required: false, type: "int", min: 0 },
  { name: "TELEGRAM_SEND_TIMEOUT_MS", required: false, type: "int", min: 1 },
  {
    name: "TELEGRAM_RATE_PER_CHAT_INTERVAL_MS",
    required: false,
    type: "int",
    min: 1000
  },
  {
    name: "TELEGRAM_RATE_GLOBAL_PER_SECOND",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_RETRY_AFTER_CAP_SECONDS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_DISPATCH_BATCH_SIZE",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_RATE_PER_BINDING_PER_HOUR",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_RATE_PER_TENANT_PER_HOUR",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_WEBHOOK_RATE_PER_MINUTE",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_MESSAGE_RETENTION_DAYS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "TELEGRAM_BINDING_RETENTION_DAYS",
    required: false,
    type: "int",
    min: 7
  },
  {
    name: "TELEGRAM_LINK_CODE_RETENTION_DAYS",
    required: false,
    type: "int",
    min: 1
  },

  // visitor_analytics (ported from awcms-micro epic #617-#624). All optional,
  // privacy-first off-by-default; see
  // src/modules/visitor-analytics/domain/visitor-analytics-config.ts. The
  // HASH_SALT cross-rule below requires a real salt whenever the module is
  // enabled (salted HMAC of visitor identifiers must not use an empty key).
  { name: "VISITOR_ANALYTICS_ENABLED", required: false, type: "bool" },
  {
    name: "VISITOR_ANALYTICS_MODE",
    required: false,
    type: "enum",
    values: ["basic", "detailed"]
  },
  { name: "VISITOR_ANALYTICS_COLLECT_ADMIN", required: false, type: "bool" },
  { name: "VISITOR_ANALYTICS_COLLECT_PUBLIC", required: false, type: "bool" },
  { name: "VISITOR_ANALYTICS_COLLECT_API", required: false, type: "bool" },
  { name: "VISITOR_ANALYTICS_DETAILED_ENABLED", required: false, type: "bool" },
  { name: "VISITOR_ANALYTICS_RAW_IP_ENABLED", required: false, type: "bool" },
  {
    name: "VISITOR_ANALYTICS_RAW_USER_AGENT_ENABLED",
    required: false,
    type: "bool"
  },
  { name: "VISITOR_ANALYTICS_GEO_ENABLED", required: false, type: "bool" },
  { name: "VISITOR_ANALYTICS_TRUST_PROXY", required: false, type: "bool" },
  { name: "VISITOR_ANALYTICS_TRUST_CLOUDFLARE", required: false, type: "bool" },
  {
    name: "VISITOR_ANALYTICS_ONLINE_WINDOW_SECONDS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "VISITOR_ANALYTICS_EVENT_RETENTION_DAYS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "VISITOR_ANALYTICS_ROLLUP_RETENTION_DAYS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "VISITOR_ANALYTICS_VISITOR_KEY_COOKIE_TTL_DAYS",
    required: false,
    type: "int",
    min: 1
  },
  // Per-IP rate-limit backstop on the PUBLIC ingest beacon
  // (`POST /api/v1/analytics/collect`). Optional; the endpoint applies safe
  // defaults (120 req / 60 s per IP) when unset or invalid.
  {
    name: "VISITOR_ANALYTICS_COLLECT_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "VISITOR_ANALYTICS_COLLECT_RATE_LIMIT_WINDOW_SEC",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "VISITOR_ANALYTICS_HASH_SALT",
    required: false,
    type: "string",
    secret: true
  },
  // comments (ADR-0041). Both are OPTIONAL, and both degrade rather than fail:
  // without the encryption key, reply-notify subscriptions store an
  // unresolvable sentinel instead of a recipient (no plaintext address ever
  // reaches disk); without the timing secret, the form's timing token is signed
  // with a per-process random key. `security:readiness` explains the cost of
  // each — see `checkCommentsSecrets` there.
  {
    name: "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "COMMENTS_TIMING_SECRET",
    required: false,
    type: "string",
    secret: true
  },
  { name: "COMMENTS_RETENTION_DAYS", required: false, type: "int", min: 1 },
  // ADR-0042 edge cache (Varnish). All optional: unset means the subsystem is
  // inert. The one dangerous combination — a purge endpoint with no token, which
  // makes every invalidation fail silently — is a CRITICAL finding in
  // `security:readiness` (`checkEdgeCacheConfigured`) rather than a shape error
  // here, because it is a relationship between two variables, not a bad value in
  // one of them.
  { name: "EDGE_CACHE_MODE", required: false, type: "string" },
  { name: "EDGE_CACHE_PURGE_ENDPOINT", required: false, type: "string" },
  {
    name: "EDGE_CACHE_PURGE_TOKEN",
    required: false,
    type: "string",
    secret: true
  },
  { name: "EDGE_CACHE_MAX_TTL_SECONDS", required: false, type: "int", min: 0 },
  {
    name: "EDGE_CACHE_STALE_WHILE_REVALIDATE_SECONDS",
    required: false,
    type: "int",
    min: 0
  },
  {
    name: "EDGE_CACHE_AUTO_REQUEST_RATE_THRESHOLD",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "EDGE_CACHE_AUTO_LATENCY_THRESHOLD_MS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "EDGE_CACHE_AUTO_WINDOW_SECONDS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "EDGE_CACHE_PUBLIC_SURFACES",
    required: false,
    type: "enum",
    values: ["pressure", "always"]
  },
  { name: "EDGE_CACHE_PURGE_BATCH_SIZE", required: false, type: "int", min: 1 },
  // Issue #1282 CDN purge (revisit of C14): off unless EDGE_CACHE_CDN_PURGE=on;
  // with it on, missing credentials are a CRITICAL `security:readiness` finding
  // and the purge worker refuses to run (the queue keeps its rows).
  { name: "EDGE_CACHE_CDN_PURGE", required: false, type: "string" },
  { name: "EDGE_CACHE_CDN_API_BASE", required: false, type: "string" },
  { name: "EDGE_CACHE_CDN_ZONE_ID", required: false, type: "string" },
  {
    name: "EDGE_CACHE_CDN_API_TOKEN",
    required: false,
    type: "string",
    secret: true
  }
];

/** Nilai placeholder yang aman di dev tapi dilarang di produksi. */
const PLACEHOLDER_SECRETS = new Set(["change-me", "changeme", "secret", ""]);

/**
 * Panjang minimum `VISITOR_ANALYTICS_HASH_SALT` saat modul aktif. Salt inilah
 * kunci HMAC yang menahan korelasi hash identifier pengunjung terhadap tabel
 * pra-komputasi; salt 1-2 karakter praktis tak memberi perlindungan itu, jadi
 * ditegakkan fail-closed di semua tier saat modul enabled.
 */
const VISITOR_ANALYTICS_HASH_SALT_MIN_LENGTH = 16;

function parseEnvFile(source: string): EnvBag {
  const bag: EnvBag = {};
  for (const rawLine of source.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    bag[key] = value;
  }
  return bag;
}

/** True when `value` base64-decodes to exactly 32 bytes (an AES-256 key). */
function isBase32ByteKey(value: string): boolean {
  try {
    return Buffer.from(value, "base64").length === 32;
  } catch {
    return false;
  }
}

function isValidUrl(value: string, protocols: readonly string[]): boolean {
  try {
    const url = new URL(value);
    return protocols.includes(url.protocol);
  } catch {
    return false;
  }
}

/**
 * The decoded key bytes an environment variable carries, whatever its shape:
 * a ring (`keyId:base64,keyId:base64`) or a single base64 key (the AUTH_* and
 * COMMENTS_* secrets). Unparseable entries contribute nothing; the variable's
 * own validator reports them.
 */
export function keyMaterialOf(env: EnvBag, name: string): Buffer[] {
  const raw = (env[name] ?? "").trim();

  if (raw === "") return [];

  const entries = raw.includes(":") ? raw.split(",") : [raw];
  const keys: Buffer[] = [];

  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const encoded = separator >= 1 ? entry.slice(separator + 1) : entry;
    const decoded = Buffer.from(encoded.trim(), "base64");

    if (decoded.length > 0) keys.push(decoded);
  }

  return keys;
}

/** Every OTHER secret key a crm_leads ring must not share material with. */
export const CRM_LEADS_FOREIGN_KEY_VARIABLES = [
  "WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS",
  "WEBSITE_ENGAGEMENT_HASH_KEYS",
  "WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS",
  "CHANNEL_SECRETS_ENCRYPTION_KEYS",
  "TELEGRAM_CHAT_ENCRYPTION_KEYS",
  "TELEGRAM_CHAT_HASH_KEYS",
  "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
  "WHATSAPP_RECIPIENT_HASH_KEYS",
  // Single-key secrets (one base64 value, not a ring).
  "AUTH_MFA_SECRET_ENCRYPTION_KEY",
  "AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY",
  "AUTH_URL_PARAM_ENCRYPTION_KEY",
  "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY"
] as const;

/** Every OTHER secret key a website_engagement ring must not share material with. */
export const WEBSITE_ENGAGEMENT_FOREIGN_KEY_VARIABLES = [
  "CRM_LEADS_ENCRYPTION_KEYS",
  "CRM_LEADS_HASH_KEYS",
  "CHANNEL_SECRETS_ENCRYPTION_KEYS",
  "TELEGRAM_CHAT_ENCRYPTION_KEYS",
  "TELEGRAM_CHAT_HASH_KEYS",
  "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
  "WHATSAPP_RECIPIENT_HASH_KEYS",
  // Single-key secrets (one base64 value, not a ring).
  "AUTH_MFA_SECRET_ENCRYPTION_KEY",
  "AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY",
  "AUTH_URL_PARAM_ENCRYPTION_KEY",
  "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY"
] as const;

/**
 * The website_engagement key problems (ADR-0155, ADR-0137 section 3, Issue
 * #1262). Optional as a whole (the module is inert without a source), but:
 * the retired single ring is refused by name; the encryption and hash rings
 * are set together, parse, and share no key; the verify-only legacy hash keys
 * need the pair, parse, and break none of the transition rules; and no ring or
 * legacy key shares material with another module's ring or single-key secret.
 * Same predicates as the runtime resolver. No value is ever echoed.
 */
export function websiteEngagementKeyProblems(env: EnvBag): string[] {
  const problems: string[] = [];
  const processEnv = env as NodeJS.ProcessEnv;

  if (isRetiredSingleRingSet(processEnv)) {
    problems.push(
      `${RETIRED_SINGLE_RING_REASON} Selama transisi: kunci lama masuk ke WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS sebagai kunci BUKAN-pertama dan ke WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS (hanya verifikasi); kunci pertama kedua cincin wajib kunci baru.`
    );
  }

  const encryptionSet =
    (env.WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS ?? "").trim() !== "";
  const hashSet = (env.WEBSITE_ENGAGEMENT_HASH_KEYS ?? "").trim() !== "";
  const legacySet =
    (env.WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS ?? "").trim() !== "";

  if (!encryptionSet && !hashSet) {
    if (legacySet) {
      problems.push(
        "WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS hanya bermakna bersama WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS dan WEBSITE_ENGAGEMENT_HASH_KEYS (kunci lama hanya untuk verifikasi token sumber)."
      );
    }

    return problems;
  }

  if (encryptionSet !== hashSet) {
    problems.push(
      "WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS dan WEBSITE_ENGAGEMENT_HASH_KEYS harus diisi bersama (kontak pengunjung dienkripsi dengan yang satu, token sumber dan identifier di-hash dengan yang lain)."
    );
    return problems;
  }

  const encryption =
    resolveWebsiteEngagementEncryptionRingUnchecked(processEnv);
  const hash = resolveWebsiteEngagementHashRingUnchecked(processEnv);
  const legacy = resolveWebsiteEngagementLegacyHashKeysUnchecked(processEnv);

  if (!encryption.ok) {
    problems.push(
      `${encryption.reason} Cincin kunci enkripsi website_engagement tidak valid (tanpa kunci yang sah, kontak pengunjung tidak dapat disimpan; tidak ada fallback plaintext).`
    );
  }

  if (!hash.ok) {
    problems.push(
      `${hash.reason} Cincin kunci hash website_engagement tidak valid (tanpa kunci yang sah, token sumber tidak dapat diverifikasi).`
    );
  }

  if (!legacy.ok) {
    problems.push(
      `${legacy.reason} Kunci hash lama website_engagement tidak valid.`
    );
  }

  if (!encryption.ok || !hash.ok || !legacy.ok) return problems;

  for (const conflict of websiteEngagementRingConflicts(
    encryption,
    hash,
    legacy.keys
  )) {
    problems.push(
      `${conflict} (ADR-0137 bagian 3: kunci HMAC tidak pernah melindungi ciphertext.)`
    );
  }

  for (const [name, keys] of [
    ["WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS", encryption.keys],
    ["WEBSITE_ENGAGEMENT_HASH_KEYS", hash.keys],
    ["WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS", legacy.keys]
  ] as const) {
    for (const other of WEBSITE_ENGAGEMENT_FOREIGN_KEY_VARIABLES) {
      const shares = keyMaterialOf(env, other).some((material) =>
        keys.some((key) => key.key.equals(material))
      );

      if (shares) {
        problems.push(
          `${name} dan ${other} tidak boleh berbagi kunci yang sama; tiap modul memakai kunci terpisah.`
        );
      }
    }
  }

  return problems;
}

/** The crm_leads key-ring problems (ADR-0153, ADR-0137 section 3). No value is ever echoed. */
export function crmLeadsKeyProblems(env: EnvBag): string[] {
  const problems: string[] = [];
  const encryptionSet = (env.CRM_LEADS_ENCRYPTION_KEYS ?? "").trim() !== "";
  const hashSet = (env.CRM_LEADS_HASH_KEYS ?? "").trim() !== "";

  if (!encryptionSet && !hashSet) return problems;

  if (encryptionSet !== hashSet) {
    problems.push(
      "CRM_LEADS_ENCRYPTION_KEYS dan CRM_LEADS_HASH_KEYS harus diisi bersama (titik kontak lead dienkripsi dengan yang satu dan di-hash dengan yang lain)."
    );
    return problems;
  }

  const encryption = resolveCrmLeadsEncryptionRingUnchecked(
    env as NodeJS.ProcessEnv
  );
  const hash = resolveCrmLeadsHashRingUnchecked(env as NodeJS.ProcessEnv);

  if (!encryption.ok) {
    problems.push(
      `${encryption.reason} Cincin kunci enkripsi crm_leads tidak valid (tanpa kunci yang sah, titik kontak lead tidak dapat disimpan; tidak ada fallback plaintext).`
    );
  }

  if (!hash.ok) {
    problems.push(
      `${hash.reason} Cincin kunci hash crm_leads tidak valid (tanpa kunci yang sah, titik kontak lead tidak dapat dicari).`
    );
  }

  if (!encryption.ok || !hash.ok) return problems;

  if (crmLeadsRingsShareAKey(encryption, hash)) {
    problems.push(
      "CRM_LEADS_ENCRYPTION_KEYS dan CRM_LEADS_HASH_KEYS tidak boleh berbagi kunci yang sama (ADR-0137 bagian 3: kunci HMAC tidak pernah melindungi ciphertext)."
    );
  }

  for (const [name, ring] of [
    ["CRM_LEADS_ENCRYPTION_KEYS", encryption],
    ["CRM_LEADS_HASH_KEYS", hash]
  ] as const) {
    for (const other of CRM_LEADS_FOREIGN_KEY_VARIABLES) {
      const shares = keyMaterialOf(env, other).some((material) =>
        ring.keys.some((key) => key.key.equals(material))
      );

      if (shares) {
        problems.push(
          `${name} dan ${other} tidak boleh berbagi kunci yang sama; tiap modul memakai kunci terpisah.`
        );
      }
    }
  }

  return problems;
}

/**
 * Non-fatal advisories printed by `config:validate` (never change its exit
 * code). Today: Mailketing v2 selected without the stage-2 acknowledgement.
 */
/**
 * Issue #1156, audit H-A of PR #1260: the customer Telegram dispatcher's login
 * must be its OWN role. The same user as the app or worker connection would
 * put the channel key ring next to a login that reads every channel secret
 * (awcms_app) or the WhatsApp sender credentials (awcms_worker). No value is
 * echoed, only the variable names.
 */
export function telegramDispatchLoginProblems(env: EnvBag): string[] {
  return dedicatedLoginProblems(
    env,
    "TELEGRAM_ENGAGEMENT_DATABASE_URL",
    "TELEGRAM_ENGAGEMENT_DATABASE_URL harus berupa URL postgres dengan user (role awcms_telegram_engagement_dispatch).",
    (name) =>
      `TELEGRAM_ENGAGEMENT_DATABASE_URL memakai user yang sama dengan ${name}; dispatcher pelanggan Telegram wajib login sebagai role-nya sendiri (awcms_telegram_engagement_dispatch).`
  );
}

/**
 * Issue #1479 (ADR-0162 O1): the sender-verify job's login must be its OWN role
 * (`awcms_email_senders_verify`, sql/460). Checked only when a value is set: a
 * deployment that has not activated the role yet is warned about
 * ({@link collectEnvWarnings}), not blocked.
 */
export function emailSendersVerifyLoginProblems(env: EnvBag): string[] {
  return dedicatedLoginProblems(
    env,
    "EMAIL_SENDERS_VERIFY_DATABASE_URL",
    "EMAIL_SENDERS_VERIFY_DATABASE_URL harus berupa URL postgres dengan user (role awcms_email_senders_verify, sql/460).",
    (name) =>
      `EMAIL_SENDERS_VERIFY_DATABASE_URL memakai user yang sama dengan ${name}; job verifikasi sender wajib login sebagai role-nya sendiri (awcms_email_senders_verify).`
  );
}

/**
 * Issue #1146 (ADR-0157 section 6): the social dispatcher's login must be its
 * OWN role, for the same reason as the Telegram one above.
 */
export function socialDispatchLoginProblems(env: EnvBag): string[] {
  return dedicatedLoginProblems(
    env,
    "SOCIAL_PUBLISHING_DATABASE_URL",
    "SOCIAL_PUBLISHING_ENABLED=true membutuhkan SOCIAL_PUBLISHING_DATABASE_URL berupa URL postgres dengan user (role awcms_social_dispatch, sql/358 dan sql/373); job dispatcher tidak pernah jatuh balik ke DATABASE_URL atau WORKER_DATABASE_URL.",
    (name) =>
      `SOCIAL_PUBLISHING_DATABASE_URL memakai user yang sama dengan ${name}; dispatcher penerbitan sosial wajib login sebagai role-nya sendiri (awcms_social_dispatch).`
  );
}

/**
 * ADR-0174 slice S2: the token-exchange job's login must be its OWN role
 * (awcms_social_token): not a shared login, and not the publish dispatcher's
 * either, so minting and publishing-decrypt authority never share a principal
 * (ADR-0174 "separation of authority"). No value is echoed.
 */
export function socialTokenLoginProblems(env: EnvBag): string[] {
  const problems = dedicatedLoginProblems(
    env,
    "SOCIAL_TOKEN_DATABASE_URL",
    "SOCIAL_TOKEN_DATABASE_URL harus berupa URL postgres dengan user (role awcms_social_token, sql/479 dan sql/482); job pertukaran token tidak pernah jatuh balik ke login lain.",
    (name) =>
      `SOCIAL_TOKEN_DATABASE_URL memakai user yang sama dengan ${name}; job pertukaran token wajib login sebagai role-nya sendiri (awcms_social_token).`
  );
  const userOf = (variable: string): string | null => {
    try {
      return (
        decodeURIComponent(new URL((env[variable] ?? "").trim()).username) ||
        null
      );
    } catch {
      return null;
    }
  };
  const tokenUser = userOf("SOCIAL_TOKEN_DATABASE_URL");

  if (
    tokenUser !== null &&
    tokenUser === userOf("SOCIAL_PUBLISHING_DATABASE_URL")
  ) {
    problems.push(
      "SOCIAL_TOKEN_DATABASE_URL memakai user yang sama dengan SOCIAL_PUBLISHING_DATABASE_URL; otoritas mencetak token dan otoritas membaca token untuk menerbitkan tidak boleh berada di satu role (ADR-0174)."
    );
  }

  return problems;
}

/**
 * ADR-0174 section 3, owner decision Q5 (a): the OAuth client secret of the
 * publishing app lives in the environment of the token job ONLY. This check
 * runs against the deployment's application environment (the web process,
 * and the source every scheduled job copies from), so ANY variable named
 * `SOCIAL_META_APP_SECRET...` here (the `_NEXT` of a rotation included) is
 * refused. Matched by prefix over the names, so the secret is never read.
 */
export function socialAppSecretPlacementProblems(env: EnvBag): string[] {
  return Object.keys(env)
    .filter(
      (name) =>
        name.startsWith("SOCIAL_META_APP_SECRET") &&
        (env[name] ?? "").trim() !== ""
    )
    .sort()
    .map(
      (name) =>
        `${name} tidak boleh ada di environment aplikasi web (ADR-0174 Q5): secret aplikasi Meta hanya milik job social-publishing:token-exchange, dan dispatcher penerbitan tidak pernah memegangnya.`
    );
}

/**
 * ADR-0174 slice S2 and owner decision Q10: the Facebook token exchange is
 * not production-ready (Meta app review and business verification are a hard
 * gate, and the provider behaviour it relies on is marked needs verification).
 */
export function socialTokenExchangeProblems(env: EnvBag): string[] {
  const problems: string[] = [];

  if ((env.SOCIAL_TOKEN_DATABASE_URL ?? "").trim() !== "") {
    problems.push(...socialTokenLoginProblems(env));
  }

  if (env.SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED !== "true") return problems;

  const appEnv = env.APP_ENV?.trim();

  // Security audit L5 of PR #1638: fail closed, an unset APP_ENV counts as
  // production for this switch.
  if (appEnv !== "development" && appEnv !== "test") {
    problems.push(
      "SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED=true ditolak di produksi (APP_ENV yang tidak diset dianggap produksi): konektor belum siap produksi sampai Meta app review dan business verification selesai serta perilaku provider yang ditandai needs verification di ADR-0174 dikonfirmasi (keputusan pemilik Q10)."
    );
  }

  if (env.SOCIAL_PUBLISHING_ENABLED !== "true") {
    problems.push(
      "SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED=true memerlukan SOCIAL_PUBLISHING_ENABLED=true (job pertukaran token adalah bagian dari modul social_publishing)."
    );
  }

  if ((env.SOCIAL_TOKEN_DATABASE_URL ?? "").trim() === "") {
    problems.push(...socialTokenLoginProblems(env));
  }

  if (!/^[0-9]{1,32}$/.test((env.SOCIAL_META_APP_ID ?? "").trim())) {
    problems.push(
      "SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED=true memerlukan SOCIAL_META_APP_ID berupa id aplikasi Meta (angka)."
    );
  }

  return problems;
}

/**
 * The shared rule of a dedicated-role job's login: present with a user, and
 * that user is none of the shared logins (app, worker, and since the #1271
 * audit L2 the setup one as well). No value is echoed.
 */
function dedicatedLoginProblems(
  env: EnvBag,
  name: string,
  missing: string,
  shared: (sharedName: string) => string
): string[] {
  const userOf = (variable: string): string | null => {
    const raw = (env[variable] ?? "").trim();

    if (raw === "") return null;

    try {
      return decodeURIComponent(new URL(raw).username) || null;
    } catch {
      return null;
    }
  };
  const dispatchUser = userOf(name);

  if (dispatchUser === null) return [missing];

  return ["DATABASE_URL", "WORKER_DATABASE_URL", "SETUP_DATABASE_URL"]
    .filter((sharedName) => userOf(sharedName) === dispatchUser)
    .map(shared);
}

export function collectEnvWarnings(env: EnvBag): string[] {
  const warnings: string[] = [];

  if (
    env.EMAIL_MAILKETING_API_VERSION?.trim() === "v2" &&
    !isMailketingV2Verified(env as NodeJS.ProcessEnv)
  ) {
    warnings.push(MAILKETING_V2_UNVERIFIED_WARNING);
  }

  if (
    env.EMAIL_SENDER_ROUTING_ENABLED?.trim() === "true" &&
    (env.EMAIL_SENDERS_VERIFY_DATABASE_URL ?? "").trim() === ""
  ) {
    warnings.push(
      "EMAIL_SENDER_ROUTING_ENABLED=true tanpa EMAIL_SENDERS_VERIFY_DATABASE_URL: job email:senders:verify menolak berjalan tanpa role awcms_email_senders_verify (sql/460), sehingga verifikasi sender kedaluwarsa dan surel sender tenant ditahan."
    );
  }

  return warnings;
}

export function validateEnv(
  env: EnvBag,
  /** Injected only by tests; production reads the node's own vCPU count. */
  vcpus: number = currentVcpuCount()
): string[] {
  const problems: string[] = [];
  const isProduction = env.APP_ENV === "production";

  for (const rule of RULES) {
    const raw = env[rule.name];
    const present = raw !== undefined && raw.trim() !== "";

    if (!present) {
      if (rule.required) {
        problems.push(`${rule.name} wajib diisi tetapi kosong/tidak ada.`);
      }
      continue;
    }

    const value = raw!.trim();

    switch (rule.type) {
      case "int": {
        if (!/^-?\d+$/.test(value)) {
          problems.push(`${rule.name} harus bilangan bulat, dapat "${value}".`);
        } else if (rule.min !== undefined && Number(value) < rule.min) {
          problems.push(`${rule.name} harus >= ${rule.min}, dapat ${value}.`);
        }
        break;
      }
      case "bool": {
        if (!BOOL_VALUES.includes(value as (typeof BOOL_VALUES)[number])) {
          problems.push(`${rule.name} harus "true"/"false", dapat "${value}".`);
        }
        break;
      }
      case "enum": {
        // PUSH_PAYLOAD_FORMAT is read case-insensitively at runtime
        // (`resolvePushPayloadFormat`), so validate the same normalised form.
        const candidate =
          rule.name === "PUSH_PAYLOAD_FORMAT" ? value.toLowerCase() : value;

        if (!rule.values!.includes(candidate)) {
          problems.push(
            `${rule.name} harus salah satu [${rule.values!.join(", ")}], dapat "${value}".`
          );
        }
        break;
      }
      case "url-postgres": {
        if (!isValidUrl(value, ["postgres:", "postgresql:"])) {
          problems.push(`${rule.name} harus URL postgres yang valid.`);
        }
        break;
      }
      case "url-http": {
        if (!isValidUrl(value, ["http:", "https:"])) {
          problems.push(`${rule.name} harus URL http(s) yang valid.`);
        } else if (isProduction && new URL(value).protocol !== "https:") {
          problems.push(`${rule.name} harus https di produksi.`);
        }
        break;
      }
      case "string":
        break;
    }

    if (rule.secret && isProduction && PLACEHOLDER_SECRETS.has(value)) {
      problems.push(
        `${rule.name} masih bernilai placeholder ("${value}") — dilarang di produksi.`
      );
    }
  }

  // Idempotency request hash is an HMAC (ADR-0129 amendment 1, issue #1000).
  // Production refuses idempotent mutations without a real key, so surface it
  // here rather than as a 500 on the first mutation.
  if (isProduction) {
    const problem = describeIdempotencySecretProblem(
      env.IDEMPOTENCY_HMAC_SECRET
    );

    if (problem !== null) {
      problems.push(
        `IDEMPOTENCY_HMAC_SECRET wajib berisi secret nyata (>= 32 karakter) di produksi, tetapi ${problem} (mis. \`openssl rand -base64 48\`).`
      );
    }
  }

  // Mailketing v2 (Issue #1159): the API host is a fixed allow-list, not an
  // operator-supplied endpoint. Same resolver the runtime uses, so a value the
  // validator accepts is a value the runtime accepts. v1 is unchanged.
  if (env.EMAIL_MAILKETING_API_VERSION?.trim() === "v2") {
    const baseUrl = resolveMailketingV2BaseUrl(
      env.EMAIL_MAILKETING_API_BASE_URL
    );

    if (!baseUrl.ok) {
      problems.push(baseUrl.reason);
    }

    const v2Token = env.EMAIL_MAILKETING_API_TOKEN ?? "";

    if (v2Token !== "" && !isMailketingTokenHeaderSafe(v2Token)) {
      problems.push(
        "EMAIL_MAILKETING_API_TOKEN tidak dapat dipakai sebagai nilai header HTTP (hanya ASCII tampak, tanpa spasi/baris baru)."
      );
    }

    if (env.EMAIL_ENABLED === "true" && v2Token.trim() === "") {
      problems.push(
        "EMAIL_MAILKETING_API_TOKEN wajib diisi saat EMAIL_ENABLED=true dan EMAIL_MAILKETING_API_VERSION=v2."
      );
    }
  }

  // Aturan silang bergantung.
  if (env.AWCMS_SYNC_ENABLED === "true") {
    const secret = env.AWCMS_SYNC_HMAC_SECRET?.trim() ?? "";
    if (secret === "" || PLACEHOLDER_SECRETS.has(secret)) {
      problems.push(
        "AWCMS_SYNC_HMAC_SECRET wajib berisi secret nyata saat AWCMS_SYNC_ENABLED=true."
      );
    }
  }

  // Cocokkan arah runtime, bukan kebalikannya. `auth/login.ts`,
  // `mfa-session-assurance.ts` dan `analytics/collect.ts` semuanya menyetel
  // `secure: process.env.AUTH_COOKIE_SECURE === "true"`, jadi apa pun yang
  // bukan persis `"true"` menghasilkan cookie sesi TANPA `Secure`.
  //
  // Versi sebelumnya menolak hanya nilai literal `"false"`. Ejaan salah seperti
  // `"1"`/`"TRUE"`/`"yes"` TIDAK lolos — aturan tipe `bool` di atas
  // (`BOOL_VALUES`) sudah menolaknya di environment mana pun, dan itu
  // diverifikasi dengan menjalankannya, bukan dibaca. Yang lolos tepat SATU
  // keadaan, dan ia justru keadaan bawaannya: **variabel tidak diset sama
  // sekali**. `required: false` mengizinkannya, dan aturan silang lama tidak
  // menyentuhnya — sehingga produksi mengirim cookie sesi lewat kanal plaintext
  // dengan `bun run config:validate` melaporkan bersih.
  //
  // HSTS tidak menutupi lubang itu: yang TIDAK dijaga HSTS justru permintaan
  // PERTAMA seorang pengguna, sebelum kebijakannya pernah diterima browser.
  //
  // Bentuk "wajib diset eksplisit" ini bukan hal baru di berkas ini:
  // `TRUSTED_PROXY_ENABLED` di bawah sudah memperlakukan kosong sebagai
  // pelanggaran, dengan alasan yang sama persis.
  if (isProduction && env.AUTH_COOKIE_SECURE !== "true") {
    const actual =
      env.AUTH_COOKIE_SECURE === undefined
        ? "tidak diset"
        : `"${env.AUTH_COOKIE_SECURE}"`;

    problems.push(
      `AUTH_COOKIE_SECURE wajib bernilai persis "true" di produksi (sekarang: ${actual}). ` +
        'Runtime membandingkannya dengan === "true", jadi tidak diset berarti cookie sesi ' +
        "dikirim TANPA atribut Secure."
    );
  }

  // visitor_analytics: enabling collection REQUIRES a real hash salt. Visitor
  // identifiers (visitor-key cookie, IP, user-agent) are stored only as salted
  // HMAC-SHA256; an empty/placeholder salt would make those hashes trivially
  // correlatable against a precomputed table. Enforced regardless of APP_ENV —
  // an empty salt with the module enabled is a privacy defect at any tier.
  if (env.VISITOR_ANALYTICS_ENABLED === "true") {
    const salt = env.VISITOR_ANALYTICS_HASH_SALT?.trim() ?? "";
    if (salt === "" || PLACEHOLDER_SECRETS.has(salt)) {
      problems.push(
        "VISITOR_ANALYTICS_HASH_SALT wajib berisi salt nyata saat VISITOR_ANALYTICS_ENABLED=true (hash identifier pengunjung tidak boleh memakai salt kosong)."
      );
    } else if (salt.length < VISITOR_ANALYTICS_HASH_SALT_MIN_LENGTH) {
      problems.push(
        `VISITOR_ANALYTICS_HASH_SALT harus minimal ${VISITOR_ANALYTICS_HASH_SALT_MIN_LENGTH} karakter saat VISITOR_ANALYTICS_ENABLED=true (salt terlalu pendek mudah ditebak/brute-force).`
      );
    }
  }

  // push_delivery (ADR-0074): enabling push REQUIRES naming an adapter. Without
  // one the resolver degrades to a provider that fails every send
  // non-retryably, so every queued notification would go terminal with an error
  // an operator only sees in the delivery-attempt ledger. Caught at config time
  // instead.
  if (env.PUSH_ENABLED === "true") {
    const provider = env.PUSH_PROVIDER?.trim() ?? "";

    if (provider === "") {
      problems.push(
        "PUSH_PROVIDER wajib diisi saat PUSH_ENABLED=true (tanpa adapter, setiap notifikasi yang diantre langsung menjadi `failed`)."
      );
    }

    // Memakai parser yang SAMA dengan adapter (`parseFcmCredentialsBase64`),
    // bukan cek terpisah. Validator yang mengimplementasikan ulang pemeriksaan
    // bebas berbeda pendapat dengan benda yang ia validasi — dan akan berbeda,
    // persis pada kasus yang tak diuji siapa pun.
    if (provider === "fcm") {
      const raw = env.PUSH_FCM_CREDENTIALS_BASE64?.trim() ?? "";

      if (raw === "") {
        problems.push(
          "PUSH_FCM_CREDENTIALS_BASE64 wajib diisi saat PUSH_PROVIDER=fcm."
        );
      } else {
        const parsed = parseFcmCredentialsBase64(raw);

        if (!parsed.ok) {
          // `reason` menyebut NAMA field dan bentuk, tidak pernah nilai —
          // parser-nya ditulis supaya `private_key` tak bisa sampai ke pesan.
          problems.push(
            `PUSH_FCM_CREDENTIALS_BASE64 tidak valid: ${parsed.reason}.`
          );
        }
      }
    }

    // Sama seperti FCM: parser yang SAMA dengan adapter, bukan cek kedua yang
    // bebas berbeda pendapat.
    if (provider === "web_push") {
      const vapid = parseVapidConfig(env as NodeJS.ProcessEnv);

      if (!vapid.ok) {
        problems.push(`Konfigurasi VAPID tidak valid: ${vapid.reason}.`);
      }

      // Issue #1106: payload deklaratif butuh `navigate` https absolut pada
      // origin publik terkonfigurasi (APP_URL). Tanpa itu produsen diam-diam
      // tetap memakai bentuk legacy, jadi saklar tampak aktif tetapi tidak
      // berbuat apa pun; lebih baik gagal di sini.
      if (
        resolvePushPayloadFormat(env as NodeJS.ProcessEnv) === "declarative" &&
        resolvePushPublicOrigin(env.APP_URL) === null
      ) {
        problems.push(
          "PUSH_PAYLOAD_FORMAT=declarative wajib APP_URL berskema https tanpa kredensial (field `navigate` payload deklaratif adalah URL https absolut pada origin publik)."
        );
      }

      // Issue #1089: rahasia auth RFC 8291 disimpan terenkripsi; tanpa cincin
      // kunci tidak ada langganan web_push yang dapat didaftarkan (gagal-tertutup).
      const authSecretRing = resolvePushAuthSecretRing(
        env as NodeJS.ProcessEnv
      );

      if (!authSecretRing.ok) {
        problems.push(
          `${authSecretRing.reason} Wajib valid saat PUSH_PROVIDER=web_push (tanpa kunci, perangkat tidak dapat didaftarkan dan rahasia auth tidak dapat didekripsi).`
        );
      }
    }
  }

  // whatsapp_delivery (ADR-0133): enabling WhatsApp REQUIRES naming an adapter
  // and, for a real one, its credential. Without them the resolver degrades to a
  // provider that fails every send non-retryably, so every queued message would
  // go terminal with an error only the attempt ledger shows. Caught at config
  // time instead.
  if (env.WHATSAPP_ENABLED === "true") {
    const provider = env.WHATSAPP_PROVIDER?.trim() ?? "";

    if (provider === "") {
      problems.push(
        "WHATSAPP_PROVIDER wajib diisi saat WHATSAPP_ENABLED=true (tanpa adapter, setiap pesan yang diantre langsung menjadi `failed`)."
      );
    }

    // The same parser the runtime uses, so the validator cannot disagree with
    // the thing it validates. Without a usable ring enqueue and the consent
    // endpoints refuse (fail closed), so enabling WhatsApp without one is a
    // config error, not a runtime surprise.
    const ring = parseRecipientHashKeys(env as NodeJS.ProcessEnv);

    if (!ring.ok) {
      problems.push(
        `${ring.reason} Wajib valid saat WHATSAPP_ENABLED=true (tanpa kunci, hash penerima tidak aman dan enqueue ditolak).`
      );
    }

    if (provider === "fonnte" && !(env.WHATSAPP_FONNTE_TOKEN?.trim() ?? "")) {
      problems.push(
        "WHATSAPP_FONNTE_TOKEN wajib diisi saat WHATSAPP_PROVIDER=fonnte."
      );
    }

    if (
      provider === "meta" &&
      (!(env.WHATSAPP_META_ACCESS_TOKEN?.trim() ?? "") ||
        !(env.WHATSAPP_META_PHONE_NUMBER_ID?.trim() ?? ""))
    ) {
      problems.push(
        "WHATSAPP_META_ACCESS_TOKEN dan WHATSAPP_META_PHONE_NUMBER_ID wajib diisi saat WHATSAPP_PROVIDER=meta."
      );
    }
  }

  // channel_accounts (ADR-0148 section 5): enabling the module REQUIRES a valid
  // secrets key ring, parsed by the same helper the runtime uses. There is no
  // plaintext fallback, so without it no credential could ever be stored. The
  // ring must not share a key with another module's encryption ring: one
  // compromised ring would then open two datasets. No value is ever echoed.
  // social_publishing (ADR-0157): the module publishes only through accounts of
  // the account registry, so enabling it without the registry is a configuration
  // that can never do anything and says nothing about why.
  if (
    env.SOCIAL_PUBLISHING_ENABLED === "true" &&
    env.CHANNEL_ACCOUNTS_ENABLED !== "true"
  ) {
    problems.push(
      "SOCIAL_PUBLISHING_ENABLED=true memerlukan CHANNEL_ACCOUNTS_ENABLED=true (penerbitan sosial hanya berjalan lewat akun terhubung dari registri akun kanal; tanpa registri, setiap akun ditolak)."
    );
  }

  // Issue #1146 (ADR-0157 section 6): the dispatcher runs ONLY as its own role
  // awcms_social_dispatch, with no fallback. Enabling the module without that
  // login is a job that refuses every run; the same user as the app or worker
  // login would put the channel key ring next to a broader credential.
  if (env.SOCIAL_PUBLISHING_ENABLED === "true") {
    problems.push(...socialDispatchLoginProblems(env));
  }

  // Issue #1479: when the sender-verify role's login is set, it must not be the
  // app, worker or setup user (the key ring would then sit next to a broader login).
  if ((env.EMAIL_SENDERS_VERIFY_DATABASE_URL ?? "").trim() !== "") {
    problems.push(...emailSendersVerifyLoginProblems(env));
  }
  // ADR-0174 slice S2: the app secret never in this environment, the token
  // job's own login, and the Facebook exchange switch.
  problems.push(...socialAppSecretPlacementProblems(env));
  problems.push(...socialTokenExchangeProblems(env));

  if (
    env.SOCIAL_PUBLISHING_FACEBOOK_ENABLED === "true" &&
    env.SOCIAL_PUBLISHING_ENABLED !== "true"
  ) {
    problems.push(
      "SOCIAL_PUBLISHING_FACEBOOK_ENABLED=true memerlukan SOCIAL_PUBLISHING_ENABLED=true (konektor Facebook Pages adalah bagian dari modul social_publishing)."
    );
  }

  if (env.CHANNEL_ACCOUNTS_ENABLED === "true") {
    const channelRing = resolveChannelSecretsRing(env as NodeJS.ProcessEnv);

    // The OAuth callback is this deployment's declared origin plus a fixed path
    // (#1215 L7). `APP_URL` is required everywhere, but the generic reader falls
    // back to a built-in default origin when it is blank; here a blank or
    // malformed origin would make the module hand a provider a redirect URI at a
    // host the operator never declared. Same predicate as the runtime.
    if (!isDeclaredAppUrl(env.APP_URL, env.APP_ENV)) {
      problems.push(
        "APP_URL wajib diisi dengan URL https absolut tanpa kredensial saat CHANNEL_ACCOUNTS_ENABLED=true (http hanya diterima bila APP_ENV=development; redirect URI OAuth akun kanal adalah origin deployment ini, dan kode otorisasi tidak boleh lewat jaringan polos; tanpa itu alur otorisasi ditolak)."
      );
    }

    if (!channelRing.ok) {
      problems.push(
        `${channelRing.reason} Wajib valid saat CHANNEL_ACCOUNTS_ENABLED=true (tanpa kunci, kredensial akun kanal tidak dapat disimpan; tidak ada fallback plaintext).`
      );
    } else {
      for (const other of [
        "TELEGRAM_CHAT_ENCRYPTION_KEYS",
        "TELEGRAM_CHAT_HASH_KEYS",
        "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
        // #1215 N7: the check used to name three rings and skip the WhatsApp
        // recipient hash ring, which is also a 32-byte `keyId:base64` ring.
        "WHATSAPP_RECIPIENT_HASH_KEYS"
      ]) {
        // Lenient on purpose, ENTRY BY ENTRY: a sibling ring that does not meet
        // the strict shape is somebody else's problem, but a key it DOES carry
        // must still not equal ours. Parsing the ring as a whole would skip every
        // entry the moment one of them is malformed (#1215 audit LOW-3).
        const sharesKey = (env[other] ?? "").split(",").some((entry) => {
          const separator = entry.indexOf(":");

          if (separator < 1) return false;

          const decoded = Buffer.from(
            entry.slice(separator + 1).trim(),
            "base64"
          );

          return (
            decoded.length > 0 &&
            channelRing.keys.some((key) => key.key.equals(decoded))
          );
        });

        if (sharesKey) {
          problems.push(
            `CHANNEL_SECRETS_ENCRYPTION_KEYS dan ${other} tidak boleh berbagi kunci yang sama; tiap modul memakai cincin kunci terpisah.`
          );
        }
      }
    }
  }

  // website_engagement (ADR-0155, ADR-0137 section 3, Issue #1262): TWO rings
  // plus the verify-only legacy hash keys of the single-ring transition. See
  // `websiteEngagementKeyProblems`.
  problems.push(...websiteEngagementKeyProblems(env));

  // crm_leads (ADR-0153, ADR-0137 section 3): TWO rings, an encryption ring and
  // an HMAC ring. Optional (the module ships off), but a PRESENT ring must
  // parse, the pair must be set together, the two must share no key with each
  // other, and neither may share a key with any other module's ring OR any
  // single-key secret of the deployment (the AUTH_* and COMMENTS_* keys are
  // one base64 value, not a ring, and used to escape this check). No value is
  // echoed.
  problems.push(...crmLeadsKeyProblems(env));
  // telegram_engagement (ADR-0152, Issue #1156): enabling the CUSTOMER bot
  // module requires its own ring (parsed by the runtime's helper), the
  // channel-account registry and its ring (a bot IS a channel account, its token
  // a channel secret), and APP_URL as an https origin (the per-bot webhook URL).
  // The ring must not share a key with any other ring. No value is echoed.
  if (env.TELEGRAM_ENGAGEMENT_ENABLED === "true") {
    const ring = resolveTelegramEngagementRing(env as NodeJS.ProcessEnv);

    if (!ring.ok) {
      problems.push(
        `${ring.reason} TELEGRAM_ENGAGEMENT_KEYS wajib berisi cincin kunci yang sah saat TELEGRAM_ENGAGEMENT_ENABLED=true (tanpa fallback plaintext).`
      );
    } else {
      for (const other of [
        "CHANNEL_SECRETS_ENCRYPTION_KEYS",
        "TELEGRAM_CHAT_ENCRYPTION_KEYS",
        "TELEGRAM_CHAT_HASH_KEYS",
        "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
        "WHATSAPP_RECIPIENT_HASH_KEYS",
        "WEBSITE_ENGAGEMENT_KEYS"
      ]) {
        const sharesKey = (env[other] ?? "").split(",").some((entry) => {
          const separator = entry.indexOf(":");

          if (separator < 1) return false;

          const decoded = Buffer.from(
            entry.slice(separator + 1).trim(),
            "base64"
          );

          return (
            decoded.length > 0 &&
            ring.keys.some((key) => key.key.equals(decoded))
          );
        });

        if (sharesKey) {
          problems.push(
            `TELEGRAM_ENGAGEMENT_KEYS dan ${other} tidak boleh berbagi kunci yang sama; tiap modul memakai cincin kunci terpisah.`
          );
        }
      }
    }

    if ((env.TELEGRAM_ENGAGEMENT_DATABASE_URL ?? "").trim() === "") {
      problems.push(
        "TELEGRAM_ENGAGEMENT_ENABLED=true membutuhkan TELEGRAM_ENGAGEMENT_DATABASE_URL (role awcms_telegram_engagement_dispatch, sql/353); job dispatcher tidak pernah jatuh balik ke DATABASE_URL."
      );
    } else {
      problems.push(...telegramDispatchLoginProblems(env));
    }

    if (env.CHANNEL_ACCOUNTS_ENABLED !== "true") {
      problems.push(
        "TELEGRAM_ENGAGEMENT_ENABLED=true membutuhkan CHANNEL_ACCOUNTS_ENABLED=true: bot pelanggan adalah akun channel_accounts."
      );
    }

    if (!/^https:\/\/[^/@\s]+/.test((env.APP_URL ?? "").trim())) {
      problems.push(
        "TELEGRAM_ENGAGEMENT_ENABLED=true membutuhkan APP_URL berupa origin https (URL webhook per bot dibangun darinya)."
      );
    }
  }

  // telegram_delivery (ADR-0140): enabling Telegram REQUIRES the bot token, its
  // public username, the webhook secret and both key rings. Without any one of
  // them the adapter would be half on: no binding could be created (no ring), the
  // webhook would accept nothing (no secret), or every send would fail
  // non-retryably (no token). Caught at config time instead. The key rings are
  // parsed by the same helper the runtime uses, so the validator cannot disagree
  // with the thing it validates; no value is ever echoed.
  if (env.TELEGRAM_ENABLED === "true") {
    if (!isValidTelegramBotToken(env.TELEGRAM_BOT_TOKEN?.trim())) {
      problems.push(
        "TELEGRAM_BOT_TOKEN wajib diisi dengan token bot Telegram yang valid saat TELEGRAM_ENABLED=true."
      );
    }

    if (resolveTelegramBotUsername(env as NodeJS.ProcessEnv) === undefined) {
      problems.push(
        "TELEGRAM_BOT_USERNAME wajib diisi (5-32 karakter huruf, angka, atau garis bawah; tanpa @) saat TELEGRAM_ENABLED=true."
      );
    }

    if (!isValidTelegramWebhookSecret(env.TELEGRAM_WEBHOOK_SECRET)) {
      problems.push(
        "TELEGRAM_WEBHOOK_SECRET wajib diisi dan kuat (43-256 karakter A-Za-z0-9_-, minimal 12 karakter berbeda, tanpa kata placeholder seperti change-me, secret, atau password) saat TELEGRAM_ENABLED=true; tanpanya, atau bila lemah, webhook menolak semua permintaan."
      );
    }

    const encryption = resolveTelegramEncryptionRingUnchecked(
      env as NodeJS.ProcessEnv
    );

    if (!encryption.ok) {
      problems.push(
        `${encryption.reason} Wajib valid saat TELEGRAM_ENABLED=true (tanpa kunci, chat id tidak dapat dienkripsi dan tidak ada binding yang dibuat).`
      );
    }

    const hash = resolveTelegramHashRingUnchecked(env as NodeJS.ProcessEnv);

    if (!hash.ok) {
      problems.push(
        `${hash.reason} Wajib valid saat TELEGRAM_ENABLED=true (tanpa kunci, chat tidak dapat dicari dan aturan satu-chat-satu-staf tidak dapat ditegakkan).`
      );
    }

    if (telegramRingsShareAKey(encryption, hash)) {
      problems.push(
        "TELEGRAM_CHAT_ENCRYPTION_KEYS dan TELEGRAM_CHAT_HASH_KEYS tidak boleh berbagi kunci yang sama; keduanya harus cincin kunci terpisah."
      );
    }
  }

  // MFA: enabling TOTP enrollment REQUIRES a real 32-byte AES-256 key (no
  // default key exists by design — a DB backup alone must not yield secrets).
  // Enforced regardless of APP_ENV: a missing/placeholder key would make every
  // enrollment fail closed at runtime, so surfacing it at config time is
  // strictly better than a confusing MFA_MISCONFIGURED in production.
  if (env.AUTH_MFA_ENABLED === "true") {
    const key = env.AUTH_MFA_SECRET_ENCRYPTION_KEY?.trim() ?? "";

    if (key === "" || PLACEHOLDER_SECRETS.has(key)) {
      problems.push(
        "AUTH_MFA_SECRET_ENCRYPTION_KEY wajib berisi key nyata saat AUTH_MFA_ENABLED=true (tidak ada default key)."
      );
    } else if (!isBase32ByteKey(key)) {
      problems.push(
        "AUTH_MFA_SECRET_ENCRYPTION_KEY harus 32 byte base64 (mis. `openssl rand -base64 32`)."
      );
    }
  }

  // OIDC/SSO (Issue #185): enabling SSO REQUIRES a real 32-byte AES-256 key to
  // encrypt tenant client secrets at rest (no default key by design). Enforced
  // regardless of APP_ENV — a missing/placeholder key makes every provider
  // create/token-exchange fail closed (SSO_MISCONFIGURED).
  if (env.AUTH_SSO_ENABLED === "true") {
    const key = env.AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? "";

    if (key === "" || PLACEHOLDER_SECRETS.has(key)) {
      problems.push(
        "AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY wajib berisi key nyata saat AUTH_SSO_ENABLED=true (tidak ada default key)."
      );
    } else if (!isBase32ByteKey(key)) {
      problems.push(
        "AUTH_SSO_CREDENTIAL_ENCRYPTION_KEY harus 32 byte base64 (mis. `openssl rand -base64 32`)."
      );
    }
  }

  // The SSRF-guard escape hatch that allows non-HTTPS/loopback OIDC endpoints
  // (`AUTH_SSO_ALLOW_INSECURE_HOSTS`) exists ONLY for a local fake IdP in tests.
  // It must never be set in production — doing so would re-open the exact SSRF
  // surface Issue #185 makes its top requirement to close.
  if (isProduction && (env.AUTH_SSO_ALLOW_INSECURE_HOSTS ?? "").trim() !== "") {
    problems.push(
      "AUTH_SSO_ALLOW_INSECURE_HOSTS harus kosong di produksi — hanya untuk fake IdP lokal saat test."
    );
  }

  // Full-online deployment-profile gate (Issue #186). This is what lets a
  // production preflight distinguish "disabled intentionally" (flag unset —
  // nothing required, LAN/offline is fine) from "misconfigured" (flag on but
  // the profile is anything other than full_online, including the explicitly
  // contradictory "disabled"). Enforced regardless of APP_ENV.
  if (env.AUTH_ONLINE_SECURITY_ENABLED === "true") {
    const profile = (env.AUTH_ONLINE_SECURITY_PROFILE ?? "").trim();

    if (profile !== "full_online") {
      problems.push(
        `AUTH_ONLINE_SECURITY_ENABLED=true membutuhkan AUTH_ONLINE_SECURITY_PROFILE=full_online; dapat ${
          profile ? `"${profile}"` : "kosong"
        }.`
      );
    }
  }

  // Cloudflare Turnstile (Issue #186): when enabled, the public site key, the
  // secret key, AND the expected hostname must all be present — the hostname is
  // required so the runtime hostname-confusion check fails closed rather than
  // being silently skipped. Independent of the deployment-profile gate above,
  // so an operator can stage the credentials before flipping the profile on.
  if (env.TURNSTILE_ENABLED === "true") {
    for (const name of [
      "TURNSTILE_SITE_KEY",
      "TURNSTILE_SECRET_KEY",
      "TURNSTILE_EXPECTED_HOSTNAME"
    ] as const) {
      if ((env[name] ?? "").trim() === "") {
        problems.push(
          `${name} wajib diisi saat TURNSTILE_ENABLED=true (Turnstile fail-closed).`
        );
      }
    }
  }

  // Tidak ada default yang aman untuk dua-duanya, jadi produksi wajib memilih
  // sadar. Profil production repo ini adalah nginx TLS-termination
  // (deployment-profiles.md), dan di sana `false` membuat setiap request
  // terlihat berasal dari IP nginx: bucket rate limit login runtuh jadi satu
  // per tenant, sehingga 20 login gagal/menit mengunci seluruh pengguna tenant
  // itu. Sebaliknya `true` pada app yang terekspos langsung membuat rate limit
  // bisa dilucuti dengan merotasi header X-Forwarded-For.
  if (isProduction && (env.TRUSTED_PROXY_ENABLED ?? "").trim() === "") {
    problems.push(
      "TRUSTED_PROXY_ENABLED wajib diset eksplisit di produksi: `true` bila ada proxy tepercaya di depan (mis. profil nginx), `false` bila app terekspos langsung."
    );
  }

  // Plafon per-SUMBER wajib >= plafon login per-tenant (#447). Kalau lebih
  // rendah, ia mengikat lebih dulu bahkan pada deployment SATU tenant — dan
  // sifat "terbukti inert pada satu tenant", yang jadi alasan perubahan itu
  // bisa mendarat tanpa flag, berhenti berlaku diam-diam.
  const sourceMax = Number.parseInt(
    (env.AUTH_SOURCE_RATE_LIMIT_MAX ?? "").trim(),
    10
  );
  const loginMax = Number.parseInt(
    (env.AUTH_LOGIN_RATE_LIMIT_MAX ?? "").trim(),
    10
  );

  if (
    Number.isInteger(sourceMax) &&
    Number.isInteger(loginMax) &&
    sourceMax < loginMax
  ) {
    problems.push(
      `AUTH_SOURCE_RATE_LIMIT_MAX (${sourceMax}) lebih kecil dari AUTH_LOGIN_RATE_LIMIT_MAX (${loginMax}): plafon per-sumber akan mengikat lebih dulu bahkan pada satu tenant, sehingga login sah tertolak sebelum plafon per-tenant tercapai.`
    );
  }

  // `APP_PROCESS_COUNT` (#1502, ADR-0172): bilangan bulat positif desimal dan
  // tidak melebihi jumlah vCPU node. Nilai tak sah DITOLAK, bukan dibulatkan ke 1.
  {
    const rawProcessCount = env.APP_PROCESS_COUNT;
    const processCount = parseAppProcessCount(rawProcessCount, vcpus);

    if (!processCount.ok) {
      problems.push(
        describeAppProcessCountProblem(rawProcessCount, processCount)
      );
    }
  }

  // `APP_SHUTDOWN_TIMEOUT_MS` (#1505, ADR-0172): batas keras drain, 1000-120000 ms.
  {
    const shutdownTimeout = parseShutdownTimeoutMs(env.APP_SHUTDOWN_TIMEOUT_MS);

    if (!shutdownTimeout.ok) {
      problems.push(shutdownTimeout.message);
    }
  }

  // Multi-instance wajib punya rate limiter bersama (#1285, ADR-0066): tanpa
  // Redis tiap instance menghitung jendelanya sendiri sehingga setiap batas
  // menjadi N kali lipat. Ini error, bukan peringatan.
  // Instance efektif = replika (`APP_INSTANCE_COUNT`) x proses per replika
  // (`APP_PROCESS_COUNT`, #1503, ADR-0172 Keputusan 3.2): tiap proses menghitung
  // jendelanya sendiri, jadi 1 replika x 2 proses sama saja dengan 2 replika.
  const instanceCount = effectiveInstanceCount(env);

  if (
    instanceCount > 1 &&
    ((env.REDIS_ENABLED ?? "").trim().toLowerCase() !== "true" ||
      (env.REDIS_URL ?? "").trim() === "")
  ) {
    problems.push(
      `APP_INSTANCE_COUNT x APP_PROCESS_COUNT = ${instanceCount} (lebih dari satu instance efektif) tetapi Redis belum dikonfigurasi: set REDIS_ENABLED=true dan REDIS_URL agar rate limiter dipakai bersama. Tanpa itu tiap instance/proses menghitung sendiri dan setiap batas menjadi ${instanceCount} kali lipat (ADR-0066, ADR-0172).`
    );
  }

  // Kunci hash IP (#1577, ADR-0172 Keputusan 3.2): tanpa `AUTH_IP_HASH_SECRET`
  // (atau berisi placeholder) tiap proses membangkitkan kunci efemeralnya
  // sendiri (`client-fingerprint.ts`), sehingga `ipHash` yang sama berbeda di
  // tiap instance/proses. Dengan lebih dari satu instance efektif itu
  // gagal-tertutup; satu instance tetap seperti sebelumnya (hanya peringatan
  // runtime).
  if (instanceCount > 1) {
    const ipHashSecret = (env.AUTH_IP_HASH_SECRET ?? "").trim();

    if (
      ipHashSecret === "" ||
      PLACEHOLDER_SECRETS.has(ipHashSecret.toLowerCase())
    ) {
      problems.push(
        `APP_INSTANCE_COUNT x APP_PROCESS_COUNT = ${instanceCount} (lebih dari satu instance efektif) tetapi AUTH_IP_HASH_SECRET kosong/placeholder: tiap proses memakai kunci hash IP acaknya sendiri sehingga ipHash tidak sebanding antar instance. Set nilai rahasia yang sama untuk semua instance (#1577, ADR-0172).`
      );
    }
  }

  // Secret token timing komentar (#1578, ADR-0172 Keputusan 3.2): tanpa
  // `COMMENTS_TIMING_SECRET` (atau placeholder, himpunan yang sama dengan
  // `timing-token.ts`) tiap proses menandatangani token dengan kunci acaknya
  // sendiri, jadi token dari satu proses ditolak proses lain. Gagal-tertutup
  // bila instance efektif > 1; satu instance tetap seperti sebelumnya.
  if (instanceCount > 1) {
    const timingSecret = (env.COMMENTS_TIMING_SECRET ?? "")
      .trim()
      .toLowerCase();

    if (
      timingSecret === "" ||
      PLACEHOLDER_SECRETS.has(timingSecret) ||
      timingSecret === "replace-me"
    ) {
      problems.push(
        `APP_INSTANCE_COUNT x APP_PROCESS_COUNT = ${instanceCount} (lebih dari satu instance efektif) tetapi COMMENTS_TIMING_SECRET kosong/placeholder: tiap proses menandatangani token timing komentar dengan kunci acaknya sendiri sehingga token dari satu proses ditolak proses lain. Set nilai rahasia yang sama untuk semua instance (#1578, ADR-0172).`
      );
    }
  }

  // `TRUSTED_PROXY_HOP_COUNT` hanya berarti bila headernya dipercaya sama
  // sekali. Menyetelnya sambil `TRUSTED_PROXY_ENABLED=false` adalah operator
  // yang mengira sudah menyetel sesuatu — persis kelas kesalahan yang
  // ditemukan #438, cuma satu tingkat lebih awal.
  if (
    (env.TRUSTED_PROXY_HOP_COUNT ?? "").trim() !== "" &&
    (env.TRUSTED_PROXY_ENABLED ?? "").trim() !== "true"
  ) {
    problems.push(
      "TRUSTED_PROXY_HOP_COUNT diset tetapi TRUSTED_PROXY_ENABLED bukan `true` — X-Forwarded-For tidak dibaca sama sekali, jadi nilainya tidak berpengaruh."
    );
  }

  // Issue #1449 — the payroll DPIA-addendum gate. Shape only here (this
  // function is pure); the artifact itself is verified by `main` below and by
  // `security:readiness`. Unset is valid (payroll off); HALF set is not.
  const addendum = readPayrollAddendumFromEnv(env);

  if (!addendum.ok && addendum.configured) {
    for (const problem of addendum.problems) {
      problems.push(`Payroll DPIA addendum: ${problem}`);
    }
  }

  return problems;
}

if (import.meta.main) {
  const fileFlagIndex = process.argv.indexOf("--file");
  let env: EnvBag = process.env;
  let source = "process.env";

  if (fileFlagIndex !== -1) {
    const filePath = process.argv[fileFlagIndex + 1];
    if (!filePath) {
      console.error("config:validate — --file butuh path.");
      process.exit(1);
    }
    env = parseEnvFile(await readFile(filePath, "utf8"));
    source = filePath;
  }

  const problems = validateEnv(env);

  // The addendum artifact is read from the checkout, which `validateEnv` (pure)
  // cannot do. Only when the shape is already valid: otherwise the shape
  // problems above are the whole story.
  if (readPayrollAddendumFromEnv(env).ok) {
    problems.push(...(await checkPayrollAddendumArtifact(env)).problems);
  }

  for (const warning of collectEnvWarnings(env)) {
    console.warn(`  ! PERINGATAN: ${warning}`);
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      `\nconfig:validate GAGAL — ${problems.length} masalah pada ${source}.`
    );
    process.exitCode = 1;
  } else {
    console.log(`config:validate OK — kontrak env terpenuhi (${source}).`);
  }
}
