/**
 * Pure rules of the channel-account WRITE screens (Issue #1154, ADR-0148 UP-08):
 * which `(provider, kind, method)` triples the registration form offers, which
 * capabilities the evidence form lets an operator pick, and which evidence a
 * cell accepts.
 *
 * Kept out of the `.astro` files and the browser module so each rule is unit
 * tested without rendering. No database, no network, no secret. The endpoint is
 * the authority for every one of these: this only decides what to OFFER.
 */
import type { CapabilityView } from "../../modules/channel-accounts/application/capability-directory";
import { PROVIDER_MATRIX } from "../../modules/channel-accounts/domain/provider-matrix";
import { capabilityRowDisplay } from "./channel-accounts-screen";

export type RegistrationChoice = {
  /** `provider|accountKind|authMode`; every part is lower snake case, so `|` is unambiguous. */
  value: string;
  provider: string;
  accountKind: string;
  authMode: string;
  /** The kind of account this one hangs under (a WABA for a phone number), or `null` for a kind with no parent. */
  parentKind: string | null;
};

/**
 * What exists to hang a registration on. A choice that needs a parent or an
 * OAuth connection is offered only when a candidate exists: offering "WhatsApp
 * phone number" with an empty parent list is a form that cannot be submitted.
 * `parents` holds `provider:parentKind`, `connections` holds `provider`.
 */
export type RegistrationAvailability = {
  parents: ReadonlySet<string>;
  connections: ReadonlySet<string>;
};

/** The id of the form field group a choice needs a parent for. The browser module builds the same string. */
export function parentFieldKey(provider: string, parentKind: string): string {
  return `parent:${provider}:${parentKind}`;
}

/** The id of the form field group an OAuth choice needs a connection for. The browser module builds the same string. */
export function connectionFieldKey(provider: string): string {
  return `conn:${provider}`;
}

/**
 * The registrations the form offers, for an admitted provider.
 *
 * With NO `available`, only the self-contained ones: a method that carries its
 * own credential (device key, bot token, API token) for a kind with no parent,
 * which need nothing else to exist. With `available`, also the OAuth methods
 * for which an ACTIVE provider authorisation exists (the account borrows its
 * token) and the child kinds for which a parent exists. A provider with no
 * connector still has no Connect button: an OAuth account here is registered
 * under an authorisation that something already obtained.
 */
export function registrationChoices(
  available?: RegistrationAvailability
): RegistrationChoice[] {
  const choices: RegistrationChoice[] = [];

  for (const [provider, row] of Object.entries(PROVIDER_MATRIX)) {
    if (!row.registrable || row.phase !== undefined) continue;

    for (const [accountKind, rule] of Object.entries(row.kinds)) {
      const parentKind = rule.parentKind ?? null;

      if (
        parentKind !== null &&
        !available?.parents.has(`${provider}:${parentKind}`)
      ) {
        continue;
      }

      for (const authMode of row.authModes) {
        if (authMode === "oauth2" && !available?.connections.has(provider)) {
          continue;
        }

        choices.push({
          value: `${provider}|${accountKind}|${authMode}`,
          provider,
          accountKind,
          authMode,
          parentKind
        });
      }
    }
  }

  return choices;
}

/** Splits a form value back into its parts, or `null` when it is not one the form offered. */
export function parseRegistrationChoice(
  value: string,
  available?: RegistrationAvailability
): RegistrationChoice | null {
  return (
    registrationChoices(available).find((choice) => choice.value === value) ??
    null
  );
}

export type CapabilityFormRow = {
  capability: string;
  /** Not offered, barred or unverified: shown in the picker, disabled. */
  disabled: boolean;
  /** A `restricted` cell: only contract evidence can unlock it. */
  restricted: boolean;
};

/** One row per capability, in the table's order: nothing is filtered out. */
export function capabilityFormRows(
  capabilities: readonly CapabilityView[]
): CapabilityFormRow[] {
  return capabilities.map((capability) => ({
    capability: capability.capability,
    disabled: capabilityRowDisplay(capability).disabled,
    restricted: capability.matrixCell === "restricted"
  }));
}

export const CAPABILITY_STATES = [
  "granted",
  "pending_approval",
  "denied"
] as const;

export const ALL_EVIDENCE_KINDS = [
  "scope_list_hash",
  "app_review_reference",
  "contract_reference",
  "written_authorization"
] as const;

/** What a `restricted` cell accepts (`CONTRACT_EVIDENCE_KINDS` of the matrix). */
export const CONTRACT_ONLY_EVIDENCE_KINDS = [
  "contract_reference",
  "written_authorization"
] as const;

/** Evidence is required to GRANT and meaningless otherwise (the endpoint's rule). */
export function stateNeedsEvidence(state: string): boolean {
  return state === "granted";
}

export function evidenceKindsFor(restricted: boolean): readonly string[] {
  return restricted ? CONTRACT_ONLY_EVIDENCE_KINDS : ALL_EVIDENCE_KINDS;
}

/** An id the server returned, accepted for a redirect only if it is a UUID. */
export function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value
    )
  );
}
