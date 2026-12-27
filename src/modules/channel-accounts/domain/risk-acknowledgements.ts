/**
 * Provider risk acknowledgements (Issue #1142, ADR-0148 section 4 and 7).
 *
 * A provider whose interface is **unofficial** (StarSender is the one recorded
 * exception to "official interfaces only", ADR-0148 I6) cannot be used until an
 * accountable person has read the risk and said so. The acknowledgement is a
 * record, not a checkbox in a form: WHICH provider, WHO, WHEN, and WHICH version
 * of the text (with a hash of the exact text shown), and it is revocable.
 *
 * ## The text is a HUMAN decision
 *
 * ADR-0148 and Issue #1142 condition (4): the wording must be approved by the
 * business owner. That is not something an agent or a pull request can do; a
 * pull request only records a decision the owner made. The owner approved the
 * StarSender wording below on 27 December 2026 (ADR-0158, last amendment).
 * A catalogue entry with `approval: null` stays unusable:
 * {@link resolveRiskAcknowledgement} answers "not approved" for it. A change of
 * the wording bumps `textVersion` and needs a new approval, which invalidates
 * every earlier acknowledgement: a person agreed to one text, not to its
 * successor.
 *
 * The approval does not switch the adapter on. That stays
 * `WHATSAPP_STARSENDER_ENABLED`, and nothing can be acknowledged without it.
 *
 * Pure: no I/O.
 */
import { createHash } from "node:crypto";

export const RISK_ACKNOWLEDGEMENT_PROVIDERS = ["starsender"] as const;

export type RiskAcknowledgementProvider =
  (typeof RISK_ACKNOWLEDGEMENT_PROVIDERS)[number];

export function isRiskAcknowledgementProvider(
  value: unknown
): value is RiskAcknowledgementProvider {
  return (
    typeof value === "string" &&
    (RISK_ACKNOWLEDGEMENT_PROVIDERS as readonly string[]).includes(value)
  );
}

/** Who approved the wording, and where that is evidenced. `null` means: nobody has. */
export type RiskTextApproval = {
  approvedBy: string;
  /** ISO date. */
  approvedOn: string;
  /** A reference a reviewer can open (an issue or ADR comment), never a person's contact detail. */
  reference: string;
};

export type RiskAcknowledgementEntry = {
  provider: RiskAcknowledgementProvider;
  textVersion: string;
  text: { en: string; id: string };
  approval: RiskTextApproval | null;
};

export const STARSENDER_RISK_TEXT_VERSION = "starsender-2026-12-1";

/**
 * The approved wording, written from the facts in the issue and ADR-0148: it
 * claims no Meta authorisation, no ban-free sending and no delivery status.
 * The owner added two lines on 27 December 2026: what passes through the
 * gateway, and the person's confirmation of a legal basis, of the notice to
 * recipients and of StarSender as a processor.
 */
const STARSENDER_RISK_TEXT = {
  en: [
    "StarSender is an UNOFFICIAL WhatsApp gateway. It is not an interface authorised or endorsed by WhatsApp or Meta.",
    "Using it may breach WhatsApp's terms of service. Your WhatsApp number can be restricted or banned, and AWCMS cannot prevent or reverse that.",
    "A response of 'success' from StarSender means only that StarSender accepted the request. It does not mean the message was delivered or read, and AWCMS will never show it as delivered.",
    "If a device disconnects or a send fails, AWCMS will not send through another device, number or provider on your behalf.",
    "Message content and the personal data in it, including the recipient number, pass through StarSender and may be stored there.",
    "You confirm that you have a legal basis for this, that recipients have been told, and that you approve StarSender as a data processor.",
    "You confirm that you are authorised to take this decision for this organisation and that you accept these risks."
  ].join("\n"),
  id: [
    "StarSender adalah gateway WhatsApp TIDAK RESMI. Ia bukan antarmuka yang diizinkan atau didukung oleh WhatsApp maupun Meta.",
    "Penggunaannya dapat melanggar ketentuan layanan WhatsApp. Nomor WhatsApp Anda dapat dibatasi atau diblokir, dan AWCMS tidak dapat mencegah ataupun memulihkannya.",
    "Respons 'success' dari StarSender hanya berarti StarSender menerima permintaan. Itu tidak berarti pesan terkirim atau terbaca, dan AWCMS tidak akan pernah menampilkannya sebagai terkirim.",
    "Bila sebuah perangkat terputus atau pengiriman gagal, AWCMS tidak akan mengirim lewat perangkat, nomor, atau penyedia lain atas nama Anda.",
    "Isi pesan beserta data pribadi di dalamnya, termasuk nomor tujuan, melewati dan dapat disimpan oleh StarSender.",
    "Anda menyatakan memiliki dasar hukum untuk itu, penerima sudah diberi tahu, dan Anda menyetujui StarSender sebagai prosesor data.",
    "Anda menyatakan berwenang mengambil keputusan ini untuk organisasi ini dan menerima risiko tersebut."
  ].join("\n")
};

const DEFAULT_CATALOGUE: Readonly<
  Record<RiskAcknowledgementProvider, RiskAcknowledgementEntry>
> = {
  starsender: {
    provider: "starsender",
    textVersion: STARSENDER_RISK_TEXT_VERSION,
    text: STARSENDER_RISK_TEXT,
    // ADR-0148 condition 4: the owner's decision, recorded as a role.
    approval: {
      approvedBy: "business owner",
      approvedOn: "2026-12-27",
      reference: "ADR-0158, amendment of 27 December 2026; Issue #1142"
    }
  }
};

let catalogue: Readonly<
  Record<RiskAcknowledgementProvider, RiskAcknowledgementEntry>
> = DEFAULT_CATALOGUE;

/**
 * Test seam: a test that exercises the approved path substitutes a catalogue. The
 * production catalogue is the constant above and changes only through review.
 */
export function overrideRiskAcknowledgementCatalogueForTests(
  next: Readonly<
    Record<RiskAcknowledgementProvider, RiskAcknowledgementEntry>
  > | null
): void {
  catalogue = next ?? DEFAULT_CATALOGUE;
}

/** SHA-256 over both texts, so a record proves WHICH words were shown, not just a version label. */
export function hashRiskText(entry: RiskAcknowledgementEntry): string {
  return createHash("sha256")
    .update(
      `${entry.provider}\n${entry.textVersion}\nen\n${entry.text.en}\nid\n${entry.text.id}`
    )
    .digest("hex");
}

export type ResolvedRiskAcknowledgement =
  | { approved: true; entry: RiskAcknowledgementEntry; textHash: string }
  | { approved: false; entry: RiskAcknowledgementEntry };

/** The current text of `provider`, and whether a human has approved it. Fail closed: no `approval`, no use. */
export function resolveRiskAcknowledgement(
  provider: RiskAcknowledgementProvider
): ResolvedRiskAcknowledgement {
  const entry = catalogue[provider];

  return entry.approval
    ? { approved: true, entry, textHash: hashRiskText(entry) }
    : { approved: false, entry };
}

/** What the acknowledgement endpoints return for a text. The approval is public metadata; no secret is involved. */
export function describeRiskAcknowledgement(
  provider: RiskAcknowledgementProvider
): {
  provider: RiskAcknowledgementProvider;
  textVersion: string;
  text: { en: string; id: string };
  approved: boolean;
  approval: RiskTextApproval | null;
} {
  const resolved = resolveRiskAcknowledgement(provider);

  return {
    provider,
    textVersion: resolved.entry.textVersion,
    text: resolved.entry.text,
    approved: resolved.approved,
    approval: resolved.entry.approval
  };
}
