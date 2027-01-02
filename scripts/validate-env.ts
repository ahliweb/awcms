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
import { listModules } from "../src/modules";
import {
  parseStrictIsoDate,
  readRouteRateLimitSettings,
  routeRateLimitBudgetProblems
} from "../src/modules/_shared/route-rate-limit";
import { enforceFenceProblem } from "../src/modules/_shared/route-rate-limit-contract-gap";
import { eventRetentionBoundProblems } from "../src/modules/visitor-analytics/domain/session-retention-windows";
import { parsePositiveInt as parseVisitorAnalyticsInt } from "../src/modules/visitor-analytics/domain/visitor-analytics-settings";
import { BOOL_VALUES, RULES, type Rule } from "./lib/env-rules";
import { looksLikePoolerUrl } from "../src/lib/database/worker-pooler-guard";
import { descriptorEnvironmentRules } from "./lib/module-environment";
import { evaluatePrivateMediaReadiness } from "../src/modules/media-library/domain/private-media-readiness";
import { resolveRecoveryPepperRing } from "../src/lib/auth/mfa-recovery-code";
import { resolvePasskeyRpConfig } from "../src/modules/identity-access/domain/passkey-rp-config";
import { resolveEmailRecipientRing } from "../src/modules/email/domain/email-recipient-ring-env";
import { resolveCommentsEmailHashRing } from "../src/modules/comments/domain/subscriber-email-hash";
import { describeIdempotencySecretProblem } from "../src/lib/security/idempotency-hmac";
import {
  isDeclaredAppUrl,
  resolveChannelSecretsRing
} from "../src/modules/channel-accounts/domain/channel-accounts-config";
import {
  MAILKETING_V2_UNVERIFIED_WARNING,
  mailketingV1DeprecationNotice,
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
import { identifierRingsShareAKey } from "../src/lib/security/identifier-protection";
import {
  resolveProfileIdentifierEncryptionRingUnchecked,
  resolveProfileIdentifierHashRingUnchecked
} from "../src/modules/profile-identity/domain/identifier-protection";
import {
  resolveProcurementIdentifierEncryptionRingUnchecked,
  resolveProcurementIdentifierHashRingUnchecked
} from "../src/modules/procurement/domain/procurement-identifier-protection";
import { readPayrollAddendumFromEnv } from "../src/modules/_shared/payroll-dpia-addendum-gate";
import {
  resolvePayoutEncryptionRingUnchecked,
  resolvePayoutHashRingUnchecked
} from "../src/lib/security/payout-account-rings";
import { describeSetupBootstrapTokenProblem } from "../src/modules/tenant-admin/domain/setup-bootstrap-token";
import { checkPayrollAddendumArtifact } from "./lib/payroll-addendum-artifact";
import { resolveTelegramEngagementRing } from "../src/modules/telegram-engagement/domain/telegram-engagement-config";
import { parseFcmCredentialsBase64 } from "../src/modules/push-delivery/domain/fcm-credentials";
import { resolvePushAuthSecretRing } from "../src/modules/push-delivery/domain/push-auth-secret";
import { resolveSyncNodeKeyRing } from "../src/modules/sync-storage/domain/sync-node-key-ring";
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

export { RULES };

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

/**
 * Every form of key material an arbitrary SECRET variable can carry, for the
 * comparison of a ring against it (Issue #1829, residual of audit F-3 of
 * #1775). `keyMaterialOf` reads a variable as base64 only, so a secret written
 * as HEX (`openssl rand -hex 32`) or as free text (a token) was invisible to
 * it: the same 32 bytes re-encoded as base64 in a ring shared a key with the
 * secret and nothing noticed. This adds, per entry, the HEX-decoded bytes and
 * the raw UTF-8 bytes. A superset of `keyMaterialOf`, used only on the FOREIGN
 * side of a comparison (the ring's own keys are base64 by construction), so it
 * can only find more reuse, never less. No value is ever echoed.
 */
export function foreignKeyMaterialOf(env: EnvBag, name: string): Buffer[] {
  const raw = (env[name] ?? "").trim();

  if (raw === "") return [];

  const forms = keyMaterialOf(env, name);
  const entries = raw.includes(":") ? raw.split(",") : [raw];

  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const body = (separator >= 1 ? entry.slice(separator + 1) : entry).trim();

    for (const text of new Set([body, entry.trim()])) {
      if (text === "") continue;

      forms.push(Buffer.from(text, "utf8"));

      if (/^(?:[0-9a-fA-F]{2})+$/.test(text)) {
        forms.push(Buffer.from(text, "hex"));
      }
    }
  }

  return forms;
}

/**
 * The secret variables a ring must not share key material with: every rule that
 * declares itself `secret: true` (the central `RULES` and every module
 * descriptor's `environment.rules`) except the ring's OWN variables. DERIVED,
 * never hand-kept (audit F-3 of #1775, extended to these rings by Issue #1829):
 * a hand-kept list silently misses every secret declared after it was written,
 * and a rule that is `secret: true` is covered the day it is declared. A
 * variable that holds no decodable key (a connection URL) never matches.
 */

export function secretForeignKeyVariables(own: readonly string[]): string[] {
  const rules: readonly Rule[] = [
    ...RULES,
    ...descriptorEnvironmentRules(listModules())
  ];

  return [
    ...new Set(
      rules
        .filter((rule) => rule.secret === true && !own.includes(rule.name))
        .map((rule) => rule.name)
    )
  ];
}

/** Every OTHER secret a crm_leads ring must not share material with (derived). */
export function crmLeadsForeignKeyVariables(): string[] {
  return secretForeignKeyVariables([
    "CRM_LEADS_ENCRYPTION_KEYS",
    "CRM_LEADS_HASH_KEYS",
    // The retired single website_engagement ring is refused by NAME elsewhere.
    "WEBSITE_ENGAGEMENT_KEYS"
  ]);
}

/** Every OTHER secret a website_engagement ring must not share material with (derived). */
export function websiteEngagementForeignKeyVariables(): string[] {
  return secretForeignKeyVariables([
    "WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS",
    "WEBSITE_ENGAGEMENT_HASH_KEYS",
    "WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS",
    "WEBSITE_ENGAGEMENT_KEYS"
  ]);
}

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
    for (const other of websiteEngagementForeignKeyVariables()) {
      const shares = foreignKeyMaterialOf(env, other).some((material) =>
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
    for (const other of crmLeadsForeignKeyVariables()) {
      const shares = foreignKeyMaterialOf(env, other).some((material) =>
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
 * Every OTHER secret variable the email recipient-hash ring must not share key
 * material with, DERIVED from the rules that declare themselves `secret: true`
 * (the central `RULES` and every module descriptor's `environment.rules`) rather
 * than kept by hand (audit F-3 of #1775). The hand-kept list had no
 * `IDEMPOTENCY_HMAC_SECRET`, `AWCMS_SYNC_HMAC_SECRET` or `COMMENTS_TIMING_SECRET`,
 * and a new secret would have joined that gap silently: a rule that is
 * `secret: true` is now covered the day it is declared. A variable that holds no
 * decodable key (a connection URL) simply never matches.
 */
export function emailRecipientForeignKeyVariables(
  ownName = "EMAIL_RECIPIENT_HASH_KEYS"
): string[] {
  return secretForeignKeyVariables([ownName]);
}

/**
 * The email recipient-hash ring problems (ADR-0179 section 2, ADR-0137 section
 * 3, Issue #1663). REQUIRED in production when email is on (slice 2b, owner
 * decision of 2026-12-07): the outbox, the suppression list and provider events
 * all hash the recipient under it, and with no ring those paths refuse, so a
 * production deployment that sends mail without one is mis-configured, not
 * degraded. Elsewhere it stays optional and `collectEnvWarnings` says so. A
 * PRESENT ring must parse strictly (exactly 32 random bytes, canonical base64,
 * no placeholder) and share no key with any other ring or secret of the
 * deployment: a leaked hash key must expose one dataset only. No value is ever
 * echoed.
 */
export function emailRecipientKeyProblems(env: EnvBag): string[] {
  if ((env.EMAIL_RECIPIENT_HASH_KEYS ?? "").trim() === "") {
    return env.APP_ENV === "production" && env.EMAIL_ENABLED === "true"
      ? [
          "EMAIL_RECIPIENT_HASH_KEYS wajib diisi di produksi saat EMAIL_ENABLED=true (cincin kunci HMAC untuk hash penerima surel: outbox, daftar suppression, dan provider events menolak menulis tanpa cincin ini; tidak ada fallback hash tanpa kunci; buat dengan `openssl rand -base64 32`, ADR-0179, Issue #1663)."
        ]
      : [];
  }

  const ring = resolveEmailRecipientRing(env as NodeJS.ProcessEnv);

  if (!ring.ok) {
    return [
      `${ring.reason} Cincin kunci hash penerima surel tidak valid (tanpa kunci yang sah, penerima uji tidak dapat disimpan; tidak ada fallback hash tanpa kunci).`
    ];
  }

  const problems: string[] = [];

  for (const other of emailRecipientForeignKeyVariables()) {
    const shares = foreignKeyMaterialOf(env, other).some((material) =>
      ring.keys.some((key) => key.key.equals(material))
    );

    if (shares) {
      problems.push(
        `EMAIL_RECIPIENT_HASH_KEYS dan ${other} tidak boleh berbagi kunci yang sama; tiap dataset memakai kunci terpisah (ADR-0179 bagian 2).`
      );
    }
  }

  return problems;
}

/**
 * The comments reply-subscription hash ring problems (ADR-0179 slice 3, ADR-0137
 * section 3, Issue #1663). Optional: with no ring no reply subscription is
 * recorded (fail closed), so an empty value is not an error here
 * (`collectEnvWarnings` says what it costs). A PRESENT ring must parse strictly
 * (exactly 32 random bytes, canonical base64, no placeholder) and share no key
 * with any other ring or secret of the deployment, the subscriber ENCRYPTION key
 * of the same table included: a leaked hash key must expose one dataset only. No
 * value is ever echoed.
 */
export function commentsEmailHashKeyProblems(env: EnvBag): string[] {
  if ((env.COMMENTS_EMAIL_HASH_KEYS ?? "").trim() === "") return [];

  const ring = resolveCommentsEmailHashRing(env as NodeJS.ProcessEnv);

  if (!ring.ok) {
    return [
      `${ring.reason} The comments reply-subscription hash ring is invalid (without a valid key no reply subscription is recorded; there is no unkeyed fallback).`
    ];
  }

  const problems: string[] = [];

  for (const other of secretForeignKeyVariables(["COMMENTS_EMAIL_HASH_KEYS"])) {
    const shares = foreignKeyMaterialOf(env, other).some((material) =>
      ring.keys.some((key) => key.key.equals(material))
    );

    if (shares) {
      problems.push(
        `COMMENTS_EMAIL_HASH_KEYS and ${other} must not share a key; every dataset uses its own key (ADR-0179 section 2).`
      );
    }
  }

  return problems;
}

/**
 * The sync node key ring problems (ADR-0200 section 2). Optional: with no ring
 * nothing changes. A PRESENT ring must parse strictly and share no key with any
 * other ring or secret of the deployment. No value is ever echoed.
 */
export function syncNodeKeyRingProblems(env: EnvBag): string[] {
  if ((env.AWCMS_SYNC_NODE_ENCRYPTION_KEYS ?? "").trim() === "") return [];

  const ring = resolveSyncNodeKeyRing(env as NodeJS.ProcessEnv);

  if (!ring.ok) {
    return [
      `${ring.reason} The sync node key ring is invalid (without a valid ring no node key is issued or accepted; there is no plaintext fallback).`
    ];
  }

  const problems: string[] = [];
  const own = ["AWCMS_SYNC_NODE_ENCRYPTION_KEYS"];

  for (const other of secretForeignKeyVariables(own)) {
    const shares = foreignKeyMaterialOf(env, other).some((material) =>
      ring.keys.some((key) => key.key.equals(material))
    );

    if (shares) {
      problems.push(
        `AWCMS_SYNC_NODE_ENCRYPTION_KEYS and ${other} must not share a key; every dataset uses its own key (ADR-0200 section 2).`
      );
    }
  }

  return problems;
}

/**
 * The identifier-protection rings, one pair per dataset (ADR-0182, Issue
 * #1704). Never one ring: a hash key that is also an encryption key would make
 * the keyed hash a function of the key material protecting the ciphertext, and
 * separate pairs per dataset keep one leaked key to one dataset.
 */
export const IDENTIFIER_PROTECTION_PAIRS = [
  {
    dataset: "profile_identity",
    encryptionName: "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
    hashName: "PROFILE_IDENTIFIER_HASH_KEYS",
    resolveEncryption: resolveProfileIdentifierEncryptionRingUnchecked,
    resolveHash: resolveProfileIdentifierHashRingUnchecked
  },
  {
    dataset: "procurement",
    encryptionName: "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
    hashName: "PROCUREMENT_IDENTIFIER_HASH_KEYS",
    resolveEncryption: resolveProcurementIdentifierEncryptionRingUnchecked,
    resolveHash: resolveProcurementIdentifierHashRingUnchecked
  },
  {
    // Issue #959 (ADR-0137): the account number of a payout account. The same rules.
    dataset: "hr_payroll",
    encryptionName: "HR_PAYOUT_ENCRYPTION_KEYS",
    hashName: "HR_PAYOUT_HASH_KEYS",
    resolveEncryption: resolvePayoutEncryptionRingUnchecked,
    resolveHash: resolvePayoutHashRingUnchecked
  }
] as const;

/**
 * The identifier-protection key problems (ADR-0182, ADR-0137 section 3). The
 * rings are optional as a whole (an install that never stores a NIK needs none),
 * but a PRESENT ring must parse, a pair must be set together, its two rings
 * must share no key, and no ring may share a key with the other dataset's pair,
 * with any other module's ring, or with a single-key secret. Same predicates as
 * the runtime resolvers. No value is ever echoed.
 */
export function identifierProtectionKeyProblems(env: EnvBag): string[] {
  const problems: string[] = [];
  const resolved: { name: string; keys: Buffer[] }[] = [];

  for (const pair of IDENTIFIER_PROTECTION_PAIRS) {
    const encryptionSet = (env[pair.encryptionName] ?? "").trim() !== "";
    const hashSet = (env[pair.hashName] ?? "").trim() !== "";

    if (!encryptionSet && !hashSet) continue;

    if (encryptionSet !== hashSet) {
      problems.push(
        `${pair.encryptionName} dan ${pair.hashName} harus diisi bersama (pengenal ${pair.dataset} dienkripsi dengan yang satu dan di-hash dengan yang lain; tanpa pasangannya tulis dan reveal pengenal terlindungi ditolak 503).`
      );
      continue;
    }

    const encryption = pair.resolveEncryption(env as NodeJS.ProcessEnv);
    const hash = pair.resolveHash(env as NodeJS.ProcessEnv);

    if (!encryption.ok) {
      problems.push(
        `${encryption.reason} Cincin kunci enkripsi pengenal ${pair.dataset} tidak valid (tanpa kunci yang sah, pengenal terlindungi tidak dapat disimpan; tidak ada fallback plaintext).`
      );
    }

    if (!hash.ok) {
      problems.push(
        `${hash.reason} Cincin kunci hash pengenal ${pair.dataset} tidak valid (tanpa kunci yang sah, pengenal terlindungi tidak dapat dicari atau dibuat unik).`
      );
    }

    if (!encryption.ok || !hash.ok) continue;

    if (identifierRingsShareAKey(encryption, hash)) {
      problems.push(
        `${pair.encryptionName} dan ${pair.hashName} tidak boleh berbagi kunci yang sama (ADR-0137 bagian 3: kunci HMAC tidak pernah melindungi ciphertext).`
      );
    }

    resolved.push(
      { name: pair.encryptionName, keys: encryption.keys.map((k) => k.key) },
      { name: pair.hashName, keys: hash.keys.map((k) => k.key) }
    );
  }

  for (const ring of resolved) {
    const others = [
      ...new Set([
        // Derived from `secret: true` (Issue #1829); the dataset pairs are named
        // too, in case a pair's rule were ever left unmarked.
        ...secretForeignKeyVariables([]),
        ...IDENTIFIER_PROTECTION_PAIRS.flatMap((pair) => [
          pair.encryptionName,
          pair.hashName
        ])
      ])
    ].filter((name) => name !== ring.name);

    for (const other of others) {
      // A pair's own two rings were compared above with a better message.
      const samePair = IDENTIFIER_PROTECTION_PAIRS.some(
        (pair) =>
          (pair.encryptionName === ring.name && pair.hashName === other) ||
          (pair.hashName === ring.name && pair.encryptionName === other)
      );

      if (samePair) continue;

      const shares = foreignKeyMaterialOf(env, other).some((material) =>
        ring.keys.some((key) => key.equals(material))
      );

      if (shares) {
        problems.push(
          `${ring.name} dan ${other} tidak boleh berbagi kunci yang sama; tiap dataset dan modul memakai kunci terpisah.`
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
 * Issue #1973: the worker connection must be direct to PostgreSQL. `runJob`
 * holds a session-level advisory lock, which is unsafe behind PgBouncer
 * transaction pooling, so `runJob` refuses at run time; this reports the same
 * condition at configuration time. The detection rule (web through PgBouncer
 * stays valid when `WORKER_DATABASE_URL` is direct) lives in
 * `src/lib/database/worker-pooler-guard.ts`. No URL is echoed.
 */
export function workerPoolerViolationForEnv(env: EnvBag): string | null {
  const workerUrl = (env.WORKER_DATABASE_URL ?? "").trim();

  // A configured worker URL is judged on its own; the global
  // `DATABASE_PGBOUNCER` flag describes the web role and is ignored.
  if (workerUrl !== "") {
    return looksLikePoolerUrl(workerUrl)
      ? "WORKER_DATABASE_URL points at a PgBouncer endpoint"
      : null;
  }

  // No worker URL: workers fall back to the web connection.
  if (env.DATABASE_PGBOUNCER?.trim() === "true") {
    return "DATABASE_PGBOUNCER=true and WORKER_DATABASE_URL is not set, so workers would use the pooled DATABASE_URL";
  }

  return looksLikePoolerUrl((env.DATABASE_URL ?? "").trim())
    ? "WORKER_DATABASE_URL is not set and DATABASE_URL points at a PgBouncer endpoint"
    : null;
}

export function workerPoolerProblems(env: EnvBag): string[] {
  const reason = workerPoolerViolationForEnv(env);
  const problems = reason
    ? [
        `${reason}: scheduled jobs (runJob) use session-level advisory locks that are unsafe behind PgBouncer transaction pooling. Set WORKER_DATABASE_URL to a direct PostgreSQL URL (the web role may keep using PgBouncer).`
      ]
    : [];

  const appReason = appRoleJobPoolerViolationForEnv(env);

  if (appReason) {
    problems.push(
      `${appReason}: the app-role scheduled jobs (hr-commission:intents:post, omnichannel-inbox:sla, channel-accounts:oauth-state:sweep) use session-level advisory locks that are unsafe behind PgBouncer transaction pooling. Set APP_DIRECT_DATABASE_URL to a direct awcms_app PostgreSQL URL (not PgBouncer); the web role may keep using PgBouncer.`
    );
  }

  return problems;
}

/**
 * Issue #2102: the three app-role `runJob` jobs open
 * `getJobAppDatabaseClient()`, which under `DATABASE_PGBOUNCER=true` needs a
 * direct `APP_DIRECT_DATABASE_URL`. Without the flag the variable is not used,
 * so only a value that points at a PgBouncer endpoint is reported then. No URL
 * is echoed.
 */
export function appRoleJobPoolerViolationForEnv(env: EnvBag): string | null {
  const directUrl = (env.APP_DIRECT_DATABASE_URL ?? "").trim();

  if (directUrl !== "") {
    return looksLikePoolerUrl(directUrl)
      ? "APP_DIRECT_DATABASE_URL points at a PgBouncer endpoint"
      : null;
  }

  if (env.DATABASE_PGBOUNCER?.trim() === "true") {
    return "DATABASE_PGBOUNCER=true and APP_DIRECT_DATABASE_URL is not set, so the app-role jobs would use the pooled DATABASE_URL";
  }

  return null;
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
 * Issue #1818 (ADR-0185 S3): the workflow purge job's login must be its OWN role
 * (`awcms_workflow_purge`, sql/792, sql/947). Checked only when a value is set:
 * the job is off by default and a deployment that has not activated the role
 * simply has no value.
 */
export function workflowPurgeLoginProblems(env: EnvBag): string[] {
  return dedicatedLoginProblems(
    env,
    "WORKFLOW_PURGE_DATABASE_URL",
    "WORKFLOW_PURGE_DATABASE_URL harus berupa URL postgres dengan user (role awcms_workflow_purge, sql/792).",
    (name) =>
      `WORKFLOW_PURGE_DATABASE_URL memakai user yang sama dengan ${name}; job purge workflow wajib login sebagai role-nya sendiri (awcms_workflow_purge).`
  );
}

/**
 * Issue #1683: the crm_leads contact-point rekey job's login must be its OWN
 * role (`awcms_crm_lead_rekey`, sql/954). Checked only when a value is set: the
 * job is operator-run and a deployment that has not activated the role simply
 * has no value.
 */
export function crmLeadsRekeyLoginProblems(env: EnvBag): string[] {
  return dedicatedLoginProblems(
    env,
    "CRM_LEADS_REKEY_DATABASE_URL",
    "CRM_LEADS_REKEY_DATABASE_URL harus berupa URL postgres dengan user (role awcms_crm_lead_rekey, sql/954).",
    (name) =>
      `CRM_LEADS_REKEY_DATABASE_URL memakai user yang sama dengan ${name}; job rekey titik kontak crm_leads wajib login sebagai role-nya sendiri (awcms_crm_lead_rekey).`
  );
}

/**
 * Issue #2352: the login of the channel-secret rekey job must be its OWN role
 * (`awcms_channel_secret_rekey`, sql/1086). Checked only when a value is set: an
 * operator activates the role for a rotation.
 */
export function channelSecretsRekeyLoginProblems(env: EnvBag): string[] {
  return dedicatedLoginProblems(
    env,
    "CHANNEL_SECRETS_REKEY_DATABASE_URL",
    "CHANNEL_SECRETS_REKEY_DATABASE_URL must be a postgres URL with a user (role awcms_channel_secret_rekey, sql/1086).",
    (name) =>
      `CHANNEL_SECRETS_REKEY_DATABASE_URL uses the same user as ${name}; channel-accounts:secrets:rekey must log in as its own role (awcms_channel_secret_rekey).`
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
 * Issue #1147 and owner decision Q10: the Instagram connector is not
 * production-ready either (Meta app review and business verification are a hard
 * gate). Both of its switches, the token jobs' and the publisher's, are refused
 * unless `APP_ENV` is explicitly `development` or `test`; an unset `APP_ENV`
 * counts as production. Both need `social_publishing` on.
 */
export function socialInstagramConnectorProblems(env: EnvBag): string[] {
  const problems: string[] = [];
  const appEnv = env.APP_ENV?.trim();
  const nonProduction = appEnv === "development" || appEnv === "test";

  for (const name of [
    "SOCIAL_TOKEN_INSTAGRAM_ENABLED",
    "SOCIAL_PUBLISHING_INSTAGRAM_ENABLED"
  ]) {
    if (env[name] !== "true") continue;

    if (!nonProduction) {
      problems.push(
        `${name}=true ditolak di produksi (APP_ENV yang tidak diset dianggap produksi): konektor Instagram belum siap produksi sampai Meta app review dan business verification selesai (keputusan pemilik Q10).`
      );
    }

    if (env.SOCIAL_PUBLISHING_ENABLED !== "true") {
      problems.push(
        `${name}=true memerlukan SOCIAL_PUBLISHING_ENABLED=true (konektor Instagram adalah bagian dari modul social_publishing).`
      );
    }
  }

  if (env.SOCIAL_TOKEN_INSTAGRAM_ENABLED === "true") {
    if ((env.SOCIAL_TOKEN_DATABASE_URL ?? "").trim() === "") {
      problems.push(...socialTokenLoginProblems(env));
    }

    if (!/^[0-9]{1,32}$/.test((env.SOCIAL_INSTAGRAM_APP_ID ?? "").trim())) {
      problems.push(
        "SOCIAL_TOKEN_INSTAGRAM_ENABLED=true memerlukan SOCIAL_INSTAGRAM_APP_ID berupa Instagram App ID (angka)."
      );
    }
  }

  return problems;
}

/**
 * The probe login of `security:readiness` (Issue #2421): a postgres URL with a
 * user that is none of the runtime logins. Checked only when a value is set.
 */
export function readinessProbeLoginProblems(env: EnvBag): string[] {
  return dedicatedLoginProblems(
    env,
    "SECURITY_READINESS_PROBE_DATABASE_URL",
    "SECURITY_READINESS_PROBE_DATABASE_URL must be a postgres URL with a user (a privileged login, used only for the rolled-back readiness probes).",
    (name) =>
      `SECURITY_READINESS_PROBE_DATABASE_URL uses the same user as ${name}; the probe login must be a separate, privileged one, and ${name} must not be privileged.`
  );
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

/**
 * The start-time warning of the ONE-RELEASE rollback switch of ADR-0181 (Issue
 * #1739). OFF is FAIL-OPEN: every caller is tenant-wide again, so a deployment
 * that still has the switch OFF must say so every time it starts, not only
 * when someone runs `security:readiness`. Silent when the module is not enabled
 * for the deployment (the switch then changes nothing).
 */
export function crmLeadsScopeNotEnforcedWarning(env: EnvBag): string | null {
  return env.CRM_LEADS_ENABLED?.trim() === "true" &&
    env.CRM_LEADS_SCOPE_ENFORCED?.trim() === "false"
    ? "CRM_LEADS_SCOPE_ENFORCED=false: pembatasan lead per business scope (ADR-0181) MATI — setiap pemanggil diperlakukan tenant-wide lagi (fail-open). Saklar ini hanya untuk satu rilis; nyalakan kembali dan hapus dari lingkungan."
    : null;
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

  // Outside production only: in production the same condition is a
  // `config:validate` ERROR (`emailRecipientKeyProblems`), and one condition
  // should not be reported twice. Owner decision of 2026-12-07 (ADR-0179 section
  // 4.5, narrowed): security mail is fail-closed too, so the warning says so.
  if (
    env.APP_ENV !== "production" &&
    env.EMAIL_ENABLED?.trim() === "true" &&
    (env.EMAIL_RECIPIENT_HASH_KEYS ?? "").trim() === ""
  ) {
    warnings.push(
      "EMAIL_ENABLED=true tanpa EMAIL_RECIPIENT_HASH_KEYS: tanpa fallback hash tanpa kunci, pengiriman uji, pengumuman, daftar suppression, dan provider events menolak menulis (503 KEY_RING_UNAVAILABLE), surel otentikasi/workflow/newsletter TIDAK diantrekan (surel security termasuk: tidak ada pengecualian), dan job pengantre (crm-follow-up:dispatch, omnichannel-inbox:sla, channel-accounts:authorization-notice, domain-events:dispatch-email) menolak berjalan (ADR-0179 bagian 4.5, Issue #1663). Di produksi ini adalah KESALAHAN config:validate; siapkan cincin ini (openssl rand -base64 32)."
    );
  }

  // ADR-0179 slice 3 (Issue #1663): reply subscriptions need the subscriber
  // ENCRYPTION key (to be deliverable) and the HASH ring (to be recorded at all).
  // With the encryption key set and no ring every subscribe is dropped without a
  // trace to the visitor, so say so. Not an error: the ring is optional.
  if (
    (env.COMMENTS_SUBSCRIBER_ENCRYPTION_KEY ?? "").trim() !== "" &&
    (env.COMMENTS_EMAIL_HASH_KEYS ?? "").trim() === ""
  ) {
    warnings.push(
      "COMMENTS_SUBSCRIBER_ENCRYPTION_KEY is set but COMMENTS_EMAIL_HASH_KEYS is empty: comment reply subscriptions are NOT recorded (there is no unkeyed hash fallback), so no reply notification is ever sent. Provide the ring (openssl rand -base64 32, k1:<base64>); ADR-0179 slice 3, Issue #1663."
    );
  }

  // ADR-0182 (Issue #1704): a production deployment without a dataset's rings
  // refuses to store that dataset's protected identifiers (503, no plaintext
  // fallback). Not an error: an install that never stores a NIK, NPWP or
  // supplier identifier needs no secret for it. Production only, so a
  // development environment is not nagged.
  if (env.APP_ENV === "production") {
    for (const pair of IDENTIFIER_PROTECTION_PAIRS) {
      if (
        (env[pair.encryptionName] ?? "").trim() === "" &&
        (env[pair.hashName] ?? "").trim() === ""
      ) {
        if (pair.dataset === "hr_payroll") {
          // Payroll is refused for everybody until its DPIA addendum is recorded
          // (Issue #1449), so before that nobody needs these keys.
          if (readPayrollAddendumFromEnv(env).ok) {
            warnings.push(
              "HR_PAYOUT_ENCRYPTION_KEYS and HR_PAYOUT_HASH_KEYS are not set: adding or revealing a payout account is refused with 503 PAYOUT_ENCRYPTION_UNAVAILABLE until both rings are provided (there is no plaintext fallback)."
            );
          }
          continue;
        }

        warnings.push(
          `${pair.encryptionName} dan ${pair.hashName} belum diisi: pengenal terlindungi ${pair.dataset} (NIK/NPWP atau pengenal pemasok) akan ditolak dengan 503 IDENTIFIER_PROTECTION_UNCONFIGURED sampai kedua cincin disediakan (tidak ada fallback plaintext).`
        );
      }
    }
  }

  // The first setup of a production deployment is refused without this token.
  // This command cannot tell whether setup has already run (it opens no
  // database connection), and an installation that has run it no longer needs
  // the token: a warning, never an error.
  const setupTokenProblem = describeSetupBootstrapTokenProblem(
    env.SETUP_BOOTSTRAP_TOKEN
  );

  if (env.APP_ENV === "production" && setupTokenProblem !== null) {
    warnings.push(
      `SETUP_BOOTSTRAP_TOKEN is ${setupTokenProblem}: POST /api/v1/setup/initialize is refused in production until it holds at least 32 characters (openssl rand -hex 32). Ignore this when setup has already run.`
    );
  }

  const v1Notice = mailketingV1DeprecationNotice(env as NodeJS.ProcessEnv);

  if (v1Notice !== null) {
    warnings.push(v1Notice);
  }

  const crmLeadsScope = crmLeadsScopeNotEnforcedWarning(env);

  if (crmLeadsScope !== null) {
    warnings.push(crmLeadsScope);
  }

  return warnings;
}

/**
 * ADR-0186: once ANY private-media variable is set the block must be complete
 * and separate from the public and sync-storage ones. Names only, never a value.
 * Nothing set is valid: private media is then simply unavailable (fail-closed).
 */
export function privateMediaConfigProblems(env: EnvBag): string[] {
  const anySet = [
    "NEWS_MEDIA_R2_PRIVATE_BUCKET",
    "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
    "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
  ].some((name) => (env[name] ?? "").trim() !== "");

  if (!anySet) return [];

  return evaluatePrivateMediaReadiness(env as NodeJS.ProcessEnv).detail;
}

/**
 * Passkey relying-party check (ADR-0168 S3 prerequisite, #1608): with
 * `AUTH_PASSKEY_ENABLED=true`, the RP ID is the exact `APP_URL` host (Q2, no
 * override) and every allowed origin (`APP_URL`'s origin plus the
 * comma-separated `AUTH_PASSKEY_EXTRA_ORIGINS`) must be that host or a
 * dot-boundary subdomain of it. The derivation lives in
 * `resolvePasskeyRpConfig`, the same function S3 uses at runtime. Silent when
 * passkeys are off.
 */
export function passkeyRpConfigProblemsFromEnv(env: EnvBag): string[] {
  if (env.AUTH_PASSKEY_ENABLED !== "true") return [];

  const resolved = resolvePasskeyRpConfig(env);

  return resolved.ok ? [] : resolved.problems;
}

export function validateEnv(
  env: EnvBag,
  /** Injected only by tests; production reads the node's own vCPU count. */
  vcpus: number = currentVcpuCount()
): string[] {
  const problems: string[] = [];
  const isProduction = env.APP_ENV === "production";

  // Central rules first, then the rules module descriptors declare for their
  // own variables (`environment.rules`, Issue #1466). A descriptor cannot
  // re-declare a central name or make anything required (the gate refuses it).
  for (const rule of [
    ...RULES,
    ...descriptorEnvironmentRules(listModules())
  ] as readonly Rule[]) {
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
        } else if (rule.max !== undefined && Number(value) > rule.max) {
          problems.push(`${rule.name} harus <= ${rule.max}, dapat ${value}.`);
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
    // ADR-0200 section 9: a node key ring, a shared secret, or both. A
    // placeholder secret is refused either way, because the server accepts it.
    const ringOnly =
      secret === "" && resolveSyncNodeKeyRing(env as NodeJS.ProcessEnv).ok;

    if (!ringOnly && (secret === "" || PLACEHOLDER_SECRETS.has(secret))) {
      problems.push(
        "AWCMS_SYNC_ENABLED=true requires a real AWCMS_SYNC_HMAC_SECRET, or AWCMS_SYNC_NODE_ENCRYPTION_KEYS and no shared secret."
      );
    }
  }

  // The purge token is the only proof of who may purge the edge cache (the VCL
  // address list cannot tell callers behind a proxy apart), and the VCL limits
  // no attempts, so a short one is refused. The value is never echoed.
  const purgeToken = (env.EDGE_CACHE_PURGE_TOKEN ?? "").trim();
  if (purgeToken !== "" && purgeToken.length < 32) {
    problems.push(
      "EDGE_CACHE_PURGE_TOKEN must be at least 32 random characters (for example `openssl rand -hex 32`), on the app and on the cache."
    );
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
  // Issue #1767: event and raw-detail retention <= the effective session
  // anonymise window. Checked whether or not the module is enabled, because the
  // purge job runs regardless. Unparseable values are the per-variable rule's.
  problems.push(
    ...eventRetentionBoundProblems({
      eventRetentionDays: parseVisitorAnalyticsInt(
        env.VISITOR_ANALYTICS_EVENT_RETENTION_DAYS
      ),
      rawDetailRetentionDays: parseVisitorAnalyticsInt(
        env.VISITOR_ANALYTICS_RAW_DETAIL_RETENTION_DAYS
      ),
      sessionAnonymizeAfterDays:
        parseVisitorAnalyticsInt(
          env.VISITOR_ANALYTICS_SESSION_ANONYMIZE_AFTER_DAYS
        ) ?? 90,
      sessionRetentionDays:
        parseVisitorAnalyticsInt(
          env.VISITOR_ANALYTICS_SESSION_RETENTION_DAYS
        ) ?? 395
    })
  );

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

  // Issue #1818: the same for the workflow purge job's login.
  if ((env.WORKFLOW_PURGE_DATABASE_URL ?? "").trim() !== "") {
    problems.push(...workflowPurgeLoginProblems(env));
  }

  // Issue #1683: the same for the crm_leads contact-point rekey job's login.
  if ((env.CRM_LEADS_REKEY_DATABASE_URL ?? "").trim() !== "") {
    problems.push(...crmLeadsRekeyLoginProblems(env));
  }

  // Issue #2421: the privileged probe login of security:readiness is a second
  // login, never one the application or a job connects with.
  if ((env.SECURITY_READINESS_PROBE_DATABASE_URL ?? "").trim() !== "") {
    problems.push(...readinessProbeLoginProblems(env));
  }

  // Issue #2352: the same for the login of the channel-secret rekey job.
  if ((env.CHANNEL_SECRETS_REKEY_DATABASE_URL ?? "").trim() !== "") {
    problems.push(...channelSecretsRekeyLoginProblems(env));
  }
  // ADR-0174 slice S2: the app secret never in this environment, the token
  // job's own login, and the Facebook exchange switch.
  problems.push(...socialAppSecretPlacementProblems(env));
  problems.push(...workerPoolerProblems(env));
  problems.push(...socialTokenExchangeProblems(env));
  problems.push(...socialInstagramConnectorProblems(env));
  problems.push(...privateMediaConfigProblems(env));

  if (
    env.SOCIAL_PUBLISHING_FACEBOOK_ENABLED === "true" &&
    env.SOCIAL_PUBLISHING_ENABLED !== "true"
  ) {
    problems.push(
      "SOCIAL_PUBLISHING_FACEBOOK_ENABLED=true memerlukan SOCIAL_PUBLISHING_ENABLED=true (konektor Facebook Pages adalah bagian dari modul social_publishing)."
    );
  }

  if (
    env.SOCIAL_PUBLISHING_TELEGRAM_ENABLED === "true" &&
    env.SOCIAL_PUBLISHING_ENABLED !== "true"
  ) {
    problems.push(
      "SOCIAL_PUBLISHING_TELEGRAM_ENABLED=true memerlukan SOCIAL_PUBLISHING_ENABLED=true (konektor kanal Telegram adalah bagian dari modul social_publishing)."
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
        "WHATSAPP_RECIPIENT_HASH_KEYS",
        "EMAIL_RECIPIENT_HASH_KEYS"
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

  // email recipient-hash ring (ADR-0179, Issue #1663): optional, but a PRESENT
  // ring must parse strictly and share no key with another ring.
  problems.push(...emailRecipientKeyProblems(env));
  // comments reply-subscription hash ring (ADR-0179 slice 3, Issue #1663):
  // optional, but a PRESENT ring must parse strictly and share no key.
  problems.push(...commentsEmailHashKeyProblems(env));

  // ADR-0200: the ring that encrypts the per-node sync keys.
  problems.push(...syncNodeKeyRingProblems(env));
  // identifier protection (ADR-0182, Issue #1704): TWO rings per dataset
  // (profile_identity, procurement), each pair set together, parsing, sharing no
  // key within or across pairs or with any other ring. Optional as a whole.
  problems.push(...identifierProtectionKeyProblems(env));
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
        "EMAIL_RECIPIENT_HASH_KEYS",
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

  problems.push(...passkeyRpConfigProblemsFromEnv(env));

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

  // MFA recovery codes (Issue #1960): a recovery code bypasses the second
  // factor, so its stored hash is keyed by a server-side pepper ring. Required
  // with MFA for the same reason as the key above: with no usable ring every
  // enrollment and regeneration fails closed at runtime.
  if (env.AUTH_MFA_ENABLED === "true") {
    const pepper = resolveRecoveryPepperRing(env);

    if (!pepper.ok) {
      problems.push(
        `AUTH_MFA_RECOVERY_PEPPER_KEYS is required when AUTH_MFA_ENABLED=true: ${pepper.reason}`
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

  // ADR-0193: the effective per-class route budgets must be coherent, and the
  // report-mode deadline must be a real date.
  for (const problem of routeRateLimitBudgetProblems(
    readRouteRateLimitSettings(env)
  )) {
    problems.push(problem);
  }

  const reportUntil = (env.ROUTE_RATE_LIMIT_REPORT_UNTIL ?? "").trim();

  if (reportUntil !== "") {
    const parsed = parseStrictIsoDate(reportUntil);
    const horizonMs = Date.now() + 365 * 86_400_000;

    if (parsed === null) {
      problems.push(
        `ROUTE_RATE_LIMIT_REPORT_UNTIL (${reportUntil}) must be a strict YYYY-MM-DD date (for example 2027-03-01).`
      );
    } else if (parsed > horizonMs) {
      problems.push(
        `ROUTE_RATE_LIMIT_REPORT_UNTIL (${reportUntil}) is more than 365 days away; the report-mode deadline is the step-1 deploy date plus 60 days.`
      );
    }
  }

  if (readRouteRateLimitSettings(env).mode === "enforce") {
    const fence = enforceFenceProblem();

    if (fence) problems.push(fence);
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
