/**
 * The central environment rules, as pure data (extracted from
 * `scripts/validate-env.ts`, Issue #1466, so a gate can read the list of central
 * names without importing the module config the validator pulls in — that
 * import chain would make the gate's package script reach the app database
 * client and change the generated `ops/run-job.sh` target list).
 */

export type Rule = {
  name: string;
  required: boolean;
  type: "string" | "int" | "bool" | "url-postgres" | "url-http" | "enum";
  values?: readonly string[];
  min?: number;
  /** Batas atas inklusif (mis. anggaran re-autentikasi #1641, batas idle sesi #1642). */
  max?: number;
  /** Rahasia yang tak boleh bernilai placeholder di produksi. */
  secret?: boolean;
};

export const BOOL_VALUES = ["true", "false"] as const;

export const RULES: readonly Rule[] = [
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
  // Set by ops/run-job.sh for job containers only (Issue #1733); floor 2.
  { name: "AWCMS_JOB_POOL_MAX", required: false, type: "int", min: 2 },
  {
    name: "DATABASE_STATEMENT_TIMEOUT_MS",
    required: false,
    type: "int",
    min: 0
  },
  { name: "DATABASE_PGBOUNCER", required: false, type: "bool" },
  { name: "WORKER_DATABASE_URL", required: false, type: "url-postgres" },
  { name: "SETUP_DATABASE_URL", required: false, type: "url-postgres" },
  // #2102: direct awcms_app login of the three app-role runJob jobs (PgBouncer profile).
  { name: "APP_DIRECT_DATABASE_URL", required: false, type: "url-postgres" },

  // #1837 F2 — plafon 7 hari = `MAX_SESSION_TTL_MIN` di `login-policy.ts`
  // (dipin tes). Tinggal di sini karena `max` bukan bagian dari
  // `ModuleEnvironmentRule`; jaminan retensi 30 hari sejak `expires_at` (#1833)
  // bergantung pada batas ini.
  {
    name: "AUTH_SESSION_TTL_MIN",
    required: false,
    type: "int",
    min: 1,
    max: 10080
  },
  // #1642 — batas inaktivitas sesi per assurance level. Batasnya SAMA dengan
  // `SESSION_IDLE_BOUNDS_MIN` di `session-idle-policy.ts` (dipin tes): plafon
  // aal2 = 60 menit (NIST SP 800-63B-4), lantai 5 menit. Tinggal di sini (bukan
  // di deskriptor identity_access) karena `max` bukan bagian dari
  // `ModuleEnvironmentRule`.
  {
    name: "AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN",
    required: false,
    type: "int",
    min: 5,
    max: 1440
  },
  {
    name: "AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN",
    required: false,
    type: "int",
    min: 5,
    max: 60
  },
  { name: "AUTH_COOKIE_SECURE", required: false, type: "bool" },
  { name: "AUTH_LOGIN_MAX_ATTEMPTS", required: false, type: "int", min: 1 },
  // #1641 — anggaran kegagalan kata sandi saat ini per SESI. Batasnya SAMA
  // dengan `REAUTH_FAILURE_BUDGET_BOUNDS` di `current-password.ts` (dipin tes).
  // Tinggal di sini (bukan di deskriptor identity_access) karena `max` bukan
  // bagian dari `ModuleEnvironmentRule`.
  {
    name: "AUTH_REAUTH_MAX_FAILURES_PER_SESSION",
    required: false,
    type: "int",
    min: 1,
    max: 10
  },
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
  // ADR-0193: the default per-principal route rate limit of the route
  // factories. `report` (the default) counts and logs and refuses nothing.
  {
    name: "ROUTE_RATE_LIMIT_MODE",
    required: false,
    type: "enum",
    values: ["report", "enforce"]
  },
  { name: "ROUTE_RATE_LIMIT_WINDOW_SEC", required: false, type: "int", min: 1 },
  { name: "ROUTE_WRITE_RATE_LIMIT_MAX", required: false, type: "int", min: 1 },
  {
    name: "ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "ROUTE_HEAVY_READ_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "ROUTE_MACHINE_BULK_RATE_LIMIT_MAX",
    required: false,
    type: "int",
    min: 1
  },
  // Deadline (an ISO date) after which a production profile still in `report`
  // mode is a security:readiness finding. Set it to the step-1 deploy date + 60 days.
  { name: "ROUTE_RATE_LIMIT_REPORT_UNTIL", required: false, type: "string" },
  // Production setup refuses to run without it; an installation that is already
  // set up no longer needs it, so its absence is a warning, not an error.
  {
    name: "SETUP_BOOTSTRAP_TOKEN",
    required: false,
    type: "string",
    secret: true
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
  // Connection timeouts of the standalone server; the boot refuses the same
  // bounds (`src/lib/server/server-timeouts.ts`, held equal by a test).
  {
    name: "APP_HEADERS_TIMEOUT_MS",
    required: false,
    type: "int",
    min: 1000,
    max: 12000
  },
  {
    name: "APP_REQUEST_TIMEOUT_MS",
    required: false,
    type: "int",
    min: 45000,
    max: 600000
  },
  {
    name: "APP_KEEP_ALIVE_TIMEOUT_MS",
    required: false,
    type: "int",
    min: 1000,
    max: 600000
  },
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
  // Issue #1960: key ring (`keyId:base64` pairs, first writes, all verify) that
  // peppers the stored hash of MFA recovery codes. Required with AUTH_MFA_ENABLED
  // (validate-env); must not share a key with the TOTP encryption key.
  {
    name: "AUTH_MFA_RECOVERY_PEPPER_KEYS",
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

  // Passkeys (ADR-0168). Off by default. The RP ID is always the exact APP_URL
  // host (Q2, no override); the extra origins are cross-checked against it by
  // `passkeyRpConfigProblemsFromEnv` in validate-env.ts.
  { name: "AUTH_PASSKEY_ENABLED", required: false, type: "bool" },
  { name: "AUTH_PASSKEY_EXTRA_ORIGINS", required: false, type: "string" },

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
  {
    name: "AWCMS_SYNC_MAX_SKEW_SEC",
    required: false,
    type: "int",
    min: 1,
    max: 600
  },
  { name: "SYNC_HMAC_ALLOW_LEGACY", required: false, type: "bool" },
  // ADR-0200 section 2: encrypts the per-node sync keys. Unset = no node key is
  // issued or accepted; the shape and the shared keys are checked in
  // `validate-env`.
  {
    name: "AWCMS_SYNC_NODE_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },

  {
    name: "STORAGE_DRIVER",
    required: false,
    type: "enum",
    values: ["local", "r2", "s3"]
  },
  { name: "LOCAL_STORAGE_PATH", required: false, type: "string" },
  { name: "R2_ENABLED", required: false, type: "bool" },
  // ADR-0186 private media: a name and a key pair (both halves secret), plus the
  // two download TTLs. The TTL range is the ABSOLUTE ceiling in code (900 s,
  // `NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS`): a value above it is
  // a mistake `config:validate` refuses, not one the endpoint would honour.
  { name: "NEWS_MEDIA_R2_PRIVATE_BUCKET", required: false, type: "string" },
  {
    name: "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS",
    required: false,
    type: "int",
    min: 1,
    max: 900
  },
  {
    name: "NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS",
    required: false,
    type: "int",
    min: 1,
    max: 900
  },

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
  // Issue #1829: the four rules below carry key or credential MATERIAL (a
  // service-account private key, a VAPID private key, provider tokens). They
  // were not marked `secret: true`, so no ring was ever checked against them
  // (audit F-3 of #1775 derives the foreign-secret list from this flag).
  {
    name: "PUSH_FCM_CREDENTIALS_BASE64",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "PUSH_AUTH_SECRET_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  { name: "PUSH_VAPID_PUBLIC_KEY", required: false, type: "string" },
  {
    name: "PUSH_VAPID_PRIVATE_KEY",
    required: false,
    type: "string",
    secret: true
  },
  { name: "PUSH_VAPID_SUBJECT", required: false, type: "string" },
  // Host suffixes ADDED to the built-in Web Push service list (see
  // `web-push-service-hosts.ts`); a comma-separated list of DNS names.
  {
    name: "PUSH_WEB_PUSH_ALLOWED_HOST_SUFFIXES",
    required: false,
    type: "string"
  },

  // whatsapp_delivery (ADR-0133, Issue #963). Off by default; off means enqueue
  // answers `refused: DISABLED` and the dispatcher claims nothing. Credentials
  // are per DEPLOYMENT, never per tenant. `WHATSAPP_PROVIDER` lists only the
  // adapters that exist.
  { name: "WHATSAPP_ENABLED", required: false, type: "bool" },
  // Issue #2342: files with a reply. Off by default.
  { name: "WHATSAPP_ATTACHMENTS_ENABLED", required: false, type: "bool" },
  // Issue #2347: messages to a business-scoped user id. Off by default.
  {
    name: "WHATSAPP_USER_ID_RECIPIENTS_ENABLED",
    required: false,
    type: "bool"
  },
  // Issue #2359: files people sent, for a module that asks. Off by default.
  { name: "WHATSAPP_MEDIA_FETCH_ENABLED", required: false, type: "bool" },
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
  {
    name: "WHATSAPP_FONNTE_TOKEN",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "WHATSAPP_META_ACCESS_TOKEN",
    required: false,
    type: "string",
    secret: true
  },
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
  // Issue #1147: the Instagram Professional connector. OFF by default, and
  // refused in production until Meta app review (Q10; the cross-rule is in
  // validate-env.ts).
  {
    name: "SOCIAL_PUBLISHING_INSTAGRAM_ENABLED",
    required: false,
    type: "bool"
  },
  // Issue #1157: the Telegram channel connector. OFF by default, like Facebook.
  {
    name: "SOCIAL_PUBLISHING_TELEGRAM_ENABLED",
    required: false,
    type: "bool"
  },
  {
    name: "SOCIAL_PUBLISHING_TELEGRAM_VERIFY_BUDGET_SECONDS",
    required: false,
    type: "int",
    // The upper bound (120) is enforced by the reader, which falls back to the
    // default for any value outside 5..120 and never to "unbounded".
    min: 5
  },
  {
    name: "SOCIAL_PUBLISHING_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  // The privileged login of the rolled-back behavioural probes of
  // security:readiness (Issue #2421). Set for that operator command only.
  {
    name: "SECURITY_READINESS_PROBE_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  // The sender-verify job's own login (Issue #1479). Read by the job only.
  {
    name: "EMAIL_SENDERS_VERIFY_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  // The workflow retention purge job's own login (Issue #1818, ADR-0185 S3).
  // Read by the job only, with no fallback. The switch that lets it delete
  // (`WORKFLOW_PURGE_ENABLED`, default off) is read next to it.
  {
    name: "WORKFLOW_PURGE_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  { name: "WORKFLOW_PURGE_ENABLED", required: false, type: "bool" },
  // The crm_leads contact-point rekey job's own login (Issue #1683, ADR-0153
  // section 5). Read by the job only, with no fallback.
  {
    name: "CRM_LEADS_REKEY_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  // The channel-secret rekey job's own login (Issue #2352, ADR-0148 section 5).
  // Read by the job only, with no fallback.
  {
    name: "CHANNEL_SECRETS_REKEY_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
  // ADR-0174 slice S2: the token-exchange job's own login (role
  // awcms_social_token). A dedicated-role login, so it stays in the central list
  // beside its siblings (SOCIAL_PUBLISHING_DATABASE_URL, ...): the dedicated-role
  // job class is outside what a descriptor may declare (#1466, K10). The
  // Facebook exchange switch and the Meta app id are declared by the
  // social_publishing descriptor. The app SECRET is deliberately not a rule:
  // config:validate refuses it in this (the web application's) environment.
  {
    name: "SOCIAL_TOKEN_DATABASE_URL",
    required: false,
    type: "url-postgres"
  },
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
  // ADR-0181 (Issue #1739): the ONE-RELEASE rollback switch of the business-scope
  // confinement of leads. Default ON; `false` is FAIL-OPEN (every caller is
  // tenant-wide again), so `security:readiness` reports it while it is OFF and
  // the process warns at start. Removed in the release after it ships.
  { name: "CRM_LEADS_SCOPE_ENFORCED", required: false, type: "bool" },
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

  // hr_payroll payout accounts (ADR-0137, Issue #959). Here and not in the module's
  // descriptor, because the code that reads them is src/lib/security/
  // payout-account-rings.ts: this file and security:readiness need it, and only the
  // module's own routes may import the module. Unset = adding and revealing an
  // account answers 503; the shape and the shared keys are checked with the
  // identifier rings in `validate-env`.
  {
    name: "HR_PAYOUT_ENCRYPTION_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  {
    name: "HR_PAYOUT_HASH_KEYS",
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
    name: "VISITOR_ANALYTICS_BEACON_ORIGIN_BINDING",
    required: false,
    type: "bool"
  },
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
    name: "VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS",
    required: false,
    type: "int",
    min: 1
  },
  {
    name: "VISITOR_ANALYTICS_SESSION_RETENTION_DAYS",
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
  // The HMAC ring that keys the hash of a reply-subscription address (Issue
  // #1663, ADR-0179 slice 3): `keyId:base64` pairs, the first key writes, all
  // keys match, exactly 32 random bytes each, never a key shared with another
  // ring or secret (`commentsEmailHashKeyProblems`). Optional: without it no
  // reply subscription is recorded (fail closed, never an unkeyed hash).
  {
    name: "COMMENTS_EMAIL_HASH_KEYS",
    required: false,
    type: "string",
    secret: true
  },
  { name: "COMMENTS_RETENTION_DAYS", required: false, type: "int", min: 1 },
  // ADR-0191 step 3a: the bound on a role grant, behind a three-state switch.
  // Unset means `report` (the check runs and audits, nothing is refused).
  {
    name: "IDENTITY_ACCESS_GRANTER_BOUND_MODE",
    required: false,
    type: "enum",
    values: ["off", "report", "enforce"]
  },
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
  // Read by the Varnish compose overlay only, never by the application.
  { name: "VARNISH_PUBLISH_ADDRESS", required: false, type: "string" },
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
