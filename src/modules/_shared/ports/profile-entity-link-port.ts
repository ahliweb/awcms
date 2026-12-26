/**
 * `ProfileEntityLinkPort` -- the ONE door through which another module links one
 * of its own records to a canonical profile (Issue #1678, ADR-0153 section 5 and
 * N2, owner decision O6). Capability `profile_entity_link` 1.0.0, provided by
 * `profile_identity`.
 *
 * ## Why a port
 *
 * `profile_identity` owns `awcms_profile_entity_links`. A consumer never writes
 * it and never reads a profile table: it asks this port, and the module that
 * owns the profile decides whether the profile may be linked.
 *
 * ## Contract
 *
 * - `link` requires the profile to be live (not soft-deleted, not merged away)
 *   in the SAME tenant. Anything else answers `not_found`, the same outcome for a
 *   missing profile, a profile of another tenant, a deleted one and a merged one
 *   (no oracle for what exists). A merged profile is REFUSED, not followed: the
 *   caller must choose the surviving profile on purpose, a link is never
 *   re-pointed silently.
 * - One link per entity (unique), so linking an entity that already has one is
 *   `entity_already_linked`, and the same entity to the same profile is
 *   `duplicate` (idempotent).
 * - The evidence is the caller's: `method` is one of the two
 *   `contact_link_evidence` methods that rest on the customer's own act (the
 *   staff methods of Issue #2331 are not accepted) and `provenanceRef` the opaque id of
 *   that evidence row. The port stores them with the actor and the time; it
 *   never resolves them (the evidence table is not its own).
 * - `unlink` DELETES the row (a link is "removed outright when it must end", and
 *   a kept row would hold the profile out of the retained-profile
 *   anonymisation for ever, `sql/940`). The revocation facts are the caller's
 *   audit record.
 * - `getByEntity` returns the link of one entity or `null`; it returns ids only,
 *   never a profile name or identifier.
 *
 * The port imports nothing from any module.
 */
export type ProfileEntityLinkMethod =
  "first_party_form" | "reply_to_addressed_message";

export type ProfileEntityLinkRef = {
  id: string;
  entityId: string;
  profileId: string;
  method: ProfileEntityLinkMethod;
  provenanceRef: string;
  linkedBy: string;
  linkedAt: string;
};

export type LinkProfileEntityInput = {
  moduleKey: string;
  entityType: string;
  entityId: string;
  profileId: string;
  method: ProfileEntityLinkMethod;
  provenanceRef: string;
  /** The signed-in person who verified the link (a tenant user id). */
  actor: string;
};

export type LinkProfileEntityResult =
  | { outcome: "linked"; link: ProfileEntityLinkRef }
  | { outcome: "duplicate"; link: ProfileEntityLinkRef }
  | { outcome: "not_found" }
  | { outcome: "entity_already_linked" };

export interface ProfileEntityLinkPort {
  link(
    tx: Bun.SQL,
    tenantId: string,
    input: LinkProfileEntityInput
  ): Promise<LinkProfileEntityResult>;
  /** Removes the link of one entity; returns what was removed, or `null`. */
  unlink(
    tx: Bun.SQL,
    tenantId: string,
    moduleKey: string,
    entityType: string,
    entityId: string
  ): Promise<ProfileEntityLinkRef | null>;
  /**
   * Removes the link whose provenance is the given evidence id (the evidence
   * is a precondition of the link: when it is revoked or erased the link ends).
   * Returns what was removed, or `null`.
   */
  unlinkByProvenance(
    tx: Bun.SQL,
    tenantId: string,
    moduleKey: string,
    entityType: string,
    provenanceRef: string
  ): Promise<ProfileEntityLinkRef | null>;
  getByEntity(
    tx: Bun.SQL,
    tenantId: string,
    moduleKey: string,
    entityType: string,
    entityId: string
  ): Promise<ProfileEntityLinkRef | null>;
}
