/**
 * The provider capability matrix v1 — a CODE MIRROR of
 * `docs/awcms/omnichannel-foundation.md` section 3 (ADR-0148 section 3).
 *
 * `tests/channel-accounts-provider-matrix.test.ts` parses that table and holds
 * this file equal to it, cell by cell: a provider's capability cannot be widened
 * in code without the documentation (and its reviewers) seeing it, and the
 * documentation cannot be edited without this file following.
 *
 * ## How a cell is read (ADR-0148 section 3)
 *
 * - `candidate`  the provider documents it. Enabling it still needs a granted
 *                capability row WITH evidence on the account.
 * - `restricted` a contract or policy limits it. Denied unless the account's
 *                capability evidence is a written contract or authorisation.
 * - `not_offered` the official interface does not offer it. Always denied.
 * - `unverified` not yet verified against the official documentation. Treated as
 *                denied until an issue verifies it and changes the cell.
 * - `not_applicable` the capability does not apply to this row. Always denied.
 * - `barred`     forbidden outright (LinkedIn member data into CRM, ADR-0148 I7).
 *                No configuration, evidence or contract reference unlocks it.
 *
 * A cell NEVER becomes usable because it reads `candidate`: the account needs a
 * `granted` capability row with evidence, and {@link evaluateCapability} is the
 * single place that decides.
 *
 * ## Phase-gated rows (Issue #1152, section 3.1 of the same document)
 *
 * A row with a `phase` (P3 or P4) records what the provider's OFFICIAL
 * documentation was read to say on a dated pass; it is not a connector. Such a
 * row is never registrable, declares no account kind and no authentication
 * mode, and {@link cellGrantability} refuses every one of its cells whatever the
 * cell reads, because the provider has not passed the release gates G1 to G6. A
 * provider leaves its phase only through its own admission ADR, which edits the
 * row, the documentation and this file in one change.
 *
 * ## When the version is bumped
 *
 * {@link PROVIDER_MATRIX_VERSION} is bumped when a cell on which a grant could
 * already exist changes its meaning.
 * Adding a phase-gated row changes no existing cell, so it does not bump
 * {@link PROVIDER_MATRIX_VERSION}: a grant verified against version 1 was
 * verified against cells that are still exactly what they were. The same holds
 * for a cell that no grant could exist on and that stays refused for every kind
 * that existed before (TikTok conversation cells, Issue #2334): a new version
 * would refuse every grant of every provider until each is recorded again.
 */
import type { ChannelAuthMode } from "./channel-accounts-constants";
import {
  connectionServesCapability,
  type ConnectionPurpose
} from "./connection-purpose";

export const PROVIDER_MATRIX_VERSION = 1;

export const CHANNEL_CAPABILITIES = [
  "publish",
  "reply",
  "dm",
  "inbound",
  "comments",
  "analytics",
  "leads",
  "ads",
  "broadcast"
] as const;

export type ChannelCapability = (typeof CHANNEL_CAPABILITIES)[number];

export type MatrixCell =
  | "candidate"
  | "restricted"
  | "not_offered"
  | "unverified"
  | "not_applicable"
  | "barred";

export type ProviderAccountKindRule = {
  /** Container identities (a WABA) hold no capability of their own; their children do. */
  container?: true;
  /** The kind the parent account must have. Absent: the account has no parent. */
  parentKind?: string;
  /**
   * Capabilities this KIND can never hold, whatever the provider's cell says
   * (the matrix cell belongs to the provider row, not to a kind). A Telegram
   * bot is not a publishing destination: its channel is (Issue #1157).
   */
  denied?: readonly ChannelCapability[];
};

/** Phase of a provider that is documented but NOT admitted (section 3.1). */
export type ProviderPhase = "P3" | "P4";

export type ProviderMatrixRow = {
  /** Present only on a phase-gated row: documented, never registrable, never grantable. */
  phase?: ProviderPhase;
  /** The first column of the documentation table, verbatim (markdown included), so the equality test can match rows. */
  docLabel: string;
  /** `false` for rows that describe a policy boundary, not an account a tenant can register. */
  registrable: boolean;
  authModes: readonly ChannelAuthMode[];
  kinds: Readonly<Record<string, ProviderAccountKindRule>>;
  cells: Readonly<Record<ChannelCapability, MatrixCell>>;
};

const C = "candidate" as const;
const R = "restricted" as const;
const N = "not_offered" as const;
const U = "unverified" as const;
const A = "not_applicable" as const;
const B = "barred" as const;

function cells(
  publish: MatrixCell,
  reply: MatrixCell,
  dm: MatrixCell,
  inbound: MatrixCell,
  comments: MatrixCell,
  analytics: MatrixCell,
  leads: MatrixCell,
  ads: MatrixCell,
  broadcast: MatrixCell
): Readonly<Record<ChannelCapability, MatrixCell>> {
  return {
    publish,
    reply,
    dm,
    inbound,
    comments,
    analytics,
    leads,
    ads,
    broadcast
  };
}

export const PROVIDER_MATRIX: Readonly<Record<string, ProviderMatrixRow>> = {
  whatsapp_cloud: {
    docLabel: "WhatsApp Cloud API (Meta), WABA phone number",
    registrable: true,
    authModes: ["oauth2", "api_token"],
    kinds: {
      waba: { container: true },
      waba_phone_number: { parentKind: "waba" }
    },
    cells: cells(N, C, C, C, N, C, U, R, C)
  },
  starsender: {
    docLabel: "StarSender device (**unofficial**)",
    registrable: true,
    authModes: ["device_key"],
    kinds: { device: {} },
    cells: cells(N, C, C, U, N, N, N, N, R)
  },
  facebook: {
    docLabel: "Facebook Page",
    registrable: true,
    authModes: ["oauth2"],
    kinds: { page: {} },
    cells: cells(C, C, C, C, C, C, C, R, R)
  },
  instagram: {
    docLabel: "Instagram Professional",
    registrable: true,
    authModes: ["oauth2"],
    kinds: { professional_account: {} },
    cells: cells(C, C, C, C, C, C, U, R, N)
  },
  threads: {
    docLabel: "Threads profile",
    registrable: true,
    authModes: ["oauth2"],
    kinds: { profile: {} },
    cells: cells(C, C, N, U, C, C, N, N, N)
  },
  tiktok: {
    docLabel: "TikTok creator / Business account",
    registrable: true,
    authModes: ["oauth2"],
    kinds: {
      // Content Posting only: no messaging or comment scope exists for it.
      creator_account: { denied: ["reply", "dm", "inbound", "comments"] },
      // An account authorised through TikTok API for Business (Issue #2334).
      // Publishing through it is another API, which is not admitted here.
      business_account: { denied: ["publish"] }
    },
    cells: cells(C, R, R, R, R, U, N, R, N)
  },
  youtube: {
    docLabel: "YouTube channel",
    registrable: true,
    authModes: ["oauth2"],
    kinds: { channel: {} },
    cells: cells(C, C, N, U, C, C, N, R, N)
  },
  linkedin: {
    docLabel: "LinkedIn organisation Page (Community Management)",
    registrable: true,
    authModes: ["oauth2"],
    kinds: { organization_page: {} },
    cells: cells(C, C, N, U, C, C, R, R, N)
  },
  linkedin_member: {
    // A policy boundary, not an account kind: member data about people is barred
    // from CRM lead creation, enrichment and audience matching (ADR-0148 I7, section 8).
    docLabel: "LinkedIn **member** data",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(A, A, N, A, A, A, B, A, A)
  },
  telegram: {
    docLabel: "Telegram bot / channel (customer scope, #1155)",
    registrable: true,
    authModes: ["bot_token"],
    kinds: {
      // A bot talks (reply, dm, inbound) but is not a publishing destination;
      // a channel is the destination and borrows its authorising bot's token
      // (ADR-0152 section 3, O7 child account; Issue #1157).
      bot: { denied: ["publish"] },
      channel: { parentKind: "bot" }
    },
    cells: cells(C, C, C, C, U, N, N, N, R)
  },
  website: {
    // First-party forms are independent of C1 (ADR-0148 section 10, #1153): not a
    // connected external account, so nothing registers here.
    docLabel: "Website first-party forms and events (#1153)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(A, A, A, C, A, A, C, A, A)
  },
  mailketing: {
    docLabel: "Email via Mailketing (#1158 to #1162)",
    registrable: true,
    authModes: ["api_token"],
    kinds: {
      esp_account: { container: true },
      sender_identity: { parentKind: "esp_account" }
    },
    cells: cells(N, N, C, R, N, U, N, N, C)
  },
  // Phase-gated rows (Issue #1152, section 3.1). Documentation only: not
  // registrable, no kind, no auth mode, every cell refused by cellGrantability.
  x: {
    phase: "P3",
    docLabel: "X account, user context (P3)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(R, R, R, R, U, U, U, U, U)
  },
  line: {
    phase: "P3",
    docLabel: "LINE Official Account, Messaging API channel (P3)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(N, C, R, C, N, U, U, N, R)
  },
  pinterest: {
    phase: "P3",
    docLabel: "Pinterest account (P3)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(R, U, U, U, U, R, R, R, U)
  },
  google_business_profile: {
    phase: "P3",
    docLabel: "Google Business Profile location (P3)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(R, R, U, U, U, R, U, U, U)
  },
  discord: {
    phase: "P4",
    docLabel: "Discord application, bot or interactions (P4)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(R, R, U, R, U, U, U, U, U)
  },
  bluesky: {
    phase: "P4",
    docLabel: "Bluesky account, AT Protocol (P4)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(U, U, U, U, U, U, U, U, U)
  },
  mastodon: {
    phase: "P4",
    docLabel: "Mastodon account on one instance (P4)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(R, R, U, U, U, U, U, U, U)
  },
  snapchat: {
    phase: "P4",
    docLabel: "Snapchat Public Profile (P4)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(R, U, U, U, U, R, U, R, U)
  },
  reddit: {
    phase: "P4",
    docLabel: "Reddit account (P4)",
    registrable: false,
    authModes: [],
    kinds: {},
    cells: cells(U, U, U, U, U, U, U, U, U)
  }
};

export function getProviderRow(provider: string): ProviderMatrixRow | null {
  return Object.hasOwn(PROVIDER_MATRIX, provider)
    ? PROVIDER_MATRIX[provider]!
    : null;
}

/** The providers a tenant may register an account for. */
export function registrableProviders(): string[] {
  return Object.entries(PROVIDER_MATRIX)
    .filter(([, row]) => row.registrable)
    .map(([provider]) => provider);
}

export type AccountShapeVerdict =
  | { ok: true; container: boolean; parentKind: string | null }
  | {
      ok: false;
      code:
        | "PROVIDER_UNKNOWN"
        | "PROVIDER_NOT_REGISTRABLE"
        | "ACCOUNT_KIND_INVALID"
        | "AUTH_MODE_INVALID";
    };

/** Is `(provider, kind, authMode)` a combination the matrix admits? Unknown anything is refused, never defaulted. */
export function checkAccountShape(
  provider: string,
  accountKind: string,
  authMode: string
): AccountShapeVerdict {
  const row = getProviderRow(provider);

  if (!row) return { ok: false, code: "PROVIDER_UNKNOWN" };
  if (!row.registrable) return { ok: false, code: "PROVIDER_NOT_REGISTRABLE" };
  if (!Object.hasOwn(row.kinds, accountKind)) {
    return { ok: false, code: "ACCOUNT_KIND_INVALID" };
  }
  if (!(row.authModes as readonly string[]).includes(authMode)) {
    return { ok: false, code: "AUTH_MODE_INVALID" };
  }

  const kind = row.kinds[accountKind]!;

  return {
    ok: true,
    container: kind.container === true,
    parentKind: kind.parentKind ?? null
  };
}

export type CapabilityDenialCode =
  | "PROVIDER_UNKNOWN"
  | "ACCOUNT_KIND_CONTAINER"
  | "PROVIDER_NOT_OFFERED"
  | "PROVIDER_BARRED"
  | "PROVIDER_UNVERIFIED"
  | "PROVIDER_RESTRICTED"
  | "CAPABILITY_NOT_RECORDED"
  | "CAPABILITY_NOT_GRANTED"
  | "EVIDENCE_MISSING"
  | "MATRIX_VERSION_STALE"
  | "ACCOUNT_NOT_USABLE"
  | "CONNECTION_NOT_ACTIVE"
  | "SCOPE_NOT_GRANTED";

export type CapabilityVerdict =
  { allowed: true } | { allowed: false; code: CapabilityDenialCode };

/**
 * The matrix's own verdict for a cell, independent of any account: can this cell
 * EVER be granted, and with what kind of evidence? Used when a capability is
 * recorded (refuse early) and again by {@link evaluateCapability} (refuse on use).
 */
export function cellGrantability(
  provider: string,
  accountKind: string,
  capability: ChannelCapability
):
  | { grantable: true; requiresContractEvidence: boolean }
  | { grantable: false; code: CapabilityDenialCode } {
  const row = getProviderRow(provider);

  if (!row) return { grantable: false, code: "PROVIDER_UNKNOWN" };

  // A phase-gated provider (section 3.1) has not passed G1 to G6: nothing on its
  // row can be granted, not even a cell that reads `candidate` or `restricted`.
  // It answers the denial an unverified cell gets (not verified for admission),
  // so no caller has a new code to mistake for something usable.
  if (row.phase) return { grantable: false, code: "PROVIDER_UNVERIFIED" };

  const kind = Object.hasOwn(row.kinds, accountKind)
    ? row.kinds[accountKind]!
    : null;

  // A container (a WABA) never performs an action itself.
  if (kind?.container) {
    return { grantable: false, code: "ACCOUNT_KIND_CONTAINER" };
  }

  // A kind-level refusal (a Telegram bot never publishes): the same answer as a
  // cell the provider does not offer.
  if (kind?.denied?.includes(capability)) {
    return { grantable: false, code: "PROVIDER_NOT_OFFERED" };
  }

  const cell = row.cells[capability];

  switch (cell) {
    case "candidate":
      return { grantable: true, requiresContractEvidence: false };
    case "restricted":
      return { grantable: true, requiresContractEvidence: true };
    case "barred":
      return { grantable: false, code: "PROVIDER_BARRED" };
    case "unverified":
      return { grantable: false, code: "PROVIDER_UNVERIFIED" };
    case "not_offered":
    case "not_applicable":
      return { grantable: false, code: "PROVIDER_NOT_OFFERED" };
  }
}

export type CapabilityEvidenceKind =
  | "scope_list_hash"
  | "app_review_reference"
  | "contract_reference"
  | "written_authorization";

/** Evidence kinds that satisfy a `restricted` cell ("denied unless separately authorised in writing"). */
export const CONTRACT_EVIDENCE_KINDS: readonly CapabilityEvidenceKind[] = [
  "contract_reference",
  "written_authorization"
];

export type CapabilityRowFacts = {
  state: "granted" | "pending_approval" | "denied" | "not_offered";
  evidenceKind: CapabilityEvidenceKind | null;
  evidenceRef: string | null;
  matrixVersion: number;
};

export type AccountFacts = {
  provider: string;
  accountKind: string;
  status: string;
  /** `null` when the account has no connection (an API-token or device account). */
  connectionGrantState: string | null;
  /** What the connection was authorized for (ADR-0205); `null` when there is none or it was not read. */
  connectionPurpose: ConnectionPurpose | null;
  /** The scopes the person granted; `null` when they were not read. Decisive on a conversation connection only. */
  connectionScopes: readonly string[] | null;
};

/**
 * THE capability decision (ADR-0148 I2). Fail-closed: every path that is not an
 * explicit, evidenced, current allow returns a denial, and a thrown error in a
 * caller must be treated as a denial too.
 *
 * Allowed only when ALL hold:
 *   1. the provider is in the matrix and the kind is not a container;
 *   2. the matrix cell is `candidate`, or `restricted` with contract evidence
 *      (`unverified`, `not_offered`, `not_applicable`, `barred` never);
 *   3. a capability row EXISTS (absence is denial), is `granted`, carries
 *      evidence, and was verified against the CURRENT matrix version;
 *   4. the account is `connected` (a pending, degraded, revoked, disabled or
 *      deleted account sends and publishes nothing);
 *   5. its connection, if any, has an `active` grant;
 *   6. that connection was authorized for the purpose the capability belongs to
 *      and, for a conversation, with the scopes it needs (ADR-0205).
 */
export function evaluateCapability(input: {
  account: AccountFacts;
  capability: ChannelCapability;
  row: CapabilityRowFacts | null;
}): CapabilityVerdict {
  const { account, capability, row } = input;
  const grantability = cellGrantability(
    account.provider,
    account.accountKind,
    capability
  );

  if (!grantability.grantable) {
    return { allowed: false, code: grantability.code };
  }

  if (!row) return { allowed: false, code: "CAPABILITY_NOT_RECORDED" };
  if (row.state !== "granted") {
    return { allowed: false, code: "CAPABILITY_NOT_GRANTED" };
  }
  if (!row.evidenceKind || !row.evidenceRef) {
    return { allowed: false, code: "EVIDENCE_MISSING" };
  }
  if (
    grantability.requiresContractEvidence &&
    !CONTRACT_EVIDENCE_KINDS.includes(row.evidenceKind)
  ) {
    return { allowed: false, code: "PROVIDER_RESTRICTED" };
  }
  if (row.matrixVersion !== PROVIDER_MATRIX_VERSION) {
    return { allowed: false, code: "MATRIX_VERSION_STALE" };
  }
  if (account.status !== "connected") {
    return { allowed: false, code: "ACCOUNT_NOT_USABLE" };
  }
  if (
    account.connectionGrantState !== null &&
    account.connectionGrantState !== "active"
  ) {
    return { allowed: false, code: "CONNECTION_NOT_ACTIVE" };
  }
  if (
    account.connectionGrantState !== null &&
    !connectionServesCapability({
      provider: account.provider,
      capability,
      purpose: account.connectionPurpose,
      grantedScopes: account.connectionScopes
    })
  ) {
    return { allowed: false, code: "SCOPE_NOT_GRANTED" };
  }

  return { allowed: true };
}

/**
 * How a registered account comes to hold the GLOBAL `(provider, external id)`
 * claim (ADR-0170, amending ADR-0148 invariant I1):
 *
 * - `registration` (the default, fail-closed): the row holds the claim from the
 *   moment it is live, in every status. It is the basis of every provider and
 *   kind for which this repository has no call that proves control of the id.
 * - `verification`: the row holds the claim only while `connected` or
 *   `degraded`, i.e. after a connector proved control of the id. A `pending`
 *   row of this basis holds nothing against other tenants.
 */
export type ClaimBasis = "registration" | "verification";

/**
 * The ONLY `(provider, kind)` pairs whose id a connector in this repository
 * proves, one entry per proof:
 *
 * - `telegram` `bot`: `telegram_engagement`'s connector calls `getMe` with the
 *   account's own bot token and refuses the endpoint unless the returned bot id
 *   equals the account's external id (`BOT_IDENTITY_MISMATCH`); only then does
 *   it report the account healthy.
 * - `mailketing` `sender_identity`: `email`'s sender verification lists the
 *   senders the provider itself has verified for the account's token and moves
 *   a sender to `connected` only when the address is on that list.
 *
 * Everything else keeps the `registration` claim: Graph API accounts (WhatsApp
 * Cloud, Facebook, Instagram, Threads) and the other OAuth providers have no
 * call that binds the id to the connection's token yet; `starsender` is
 * operator-attested (`attest-device`), which is not proof; `mailketing`
 * `esp_account` is proven only as "this token works", not as "this id is that
 * token's account"; `telegram` `channel` is not checked by `getMe`. A provider
 * enters this table in the SAME change as the connector call that proves it,
 * and `tests/channel-accounts-claim-basis.test.ts` pins the table.
 */
export const VERIFIED_CLAIM_KINDS: Readonly<Record<string, readonly string[]>> =
  {
    telegram: ["bot"],
    mailketing: ["sender_identity"]
  };

export function claimBasisFor(provider: string, kind: string): ClaimBasis {
  return Object.hasOwn(VERIFIED_CLAIM_KINDS, provider) &&
    VERIFIED_CLAIM_KINDS[provider]!.includes(kind)
    ? "verification"
    : "registration";
}

/**
 * The SHAPE an external id must have, per `(provider, kind)` (ADR-0170, audit
 * H1). The claim index is keyed by kind, and this keeps the id namespaces of
 * two kinds from being made to overlap on purpose: a Telegram channel cannot be
 * named with a bot's integer id, a Mailketing ESP login cannot be named like a
 * sender's address, a sender is always the lowercase address.
 *
 * Only shapes the provider documents are enforced, and the ones the repository's
 * own connectors already enforce at use time (`FACEBOOK_PAGE_ID`, the WhatsApp
 * phone number id, the StarSender device id). Everything else is left open on
 * purpose (TikTok, LinkedIn, Threads and so on have no id format this repository
 * has verified): an over-tight guess would refuse a real account.
 *
 * Pure and independent of any stored data, so a refusal here is the same for
 * every caller and reveals nothing about other tenants.
 */
const EXTERNAL_ID_SHAPES: Readonly<
  Record<string, Readonly<Record<string, RegExp>>>
> = {
  telegram: {
    // A bot's id is a positive integer. (Proven at connect time by getMe.)
    bot: /^[1-9][0-9]{0,19}$/
  },
  mailketing: {
    // An ESP login is a label, NEVER an address: addresses are sender ids.
    esp_account: /^[^@\s]{1,256}$/,
    // A sender is its normalised (lowercase) address.
    sender_identity:
      /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/
  },
  whatsapp_cloud: {
    // No leading zero: `0123` and `123` must not be two spellings of one id.
    waba: /^[1-9][0-9]{4,24}$/,
    waba_phone_number: /^[1-9][0-9]{4,24}$/
  },
  facebook: { page: /^[1-9][0-9]{0,31}$/ },
  instagram: { professional_account: /^[1-9][0-9]{0,31}$/ },
  starsender: { device: /^[A-Za-z0-9._:-]{1,128}$/ }
};

/** A telegram `channel` is `-100<digits>` or `@username`; never a bare integer (that is a bot id). */
const TELEGRAM_CHANNEL_ID = /^(-100[0-9]{5,16}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

/**
 * The ONE spelling an id is stored (and looked up) under, applied BEFORE the
 * claim index sees it (audit L-d). A Telegram username is case-insensitive, so
 * `@VictimChannel` and `@victimchannel` are one channel and must be one claim;
 * numeric ids refuse a leading zero in their shape instead of being rewritten.
 * Left as written, because the provider's semantics are not documented: the
 * Mailketing ESP login label, the StarSender device id, and every provider with
 * an open shape. Mailketing senders are REFUSED unless already lowercase
 * (`sender_identity` shape), not rewritten.
 */
export function normalizeExternalId(
  provider: string,
  kind: string,
  externalId: string
): string {
  return provider === "telegram" &&
    kind === "channel" &&
    externalId.startsWith("@")
    ? externalId.toLowerCase()
    : externalId;
}

export function externalIdShapeOk(
  provider: string,
  kind: string,
  externalId: string
): boolean {
  if (provider === "telegram" && kind === "channel") {
    return TELEGRAM_CHANNEL_ID.test(externalId);
  }

  const byKind = Object.hasOwn(EXTERNAL_ID_SHAPES, provider)
    ? EXTERNAL_ID_SHAPES[provider]!
    : null;
  const shape = byKind && Object.hasOwn(byKind, kind) ? byKind[kind]! : null;

  return shape === null || shape.test(externalId);
}
