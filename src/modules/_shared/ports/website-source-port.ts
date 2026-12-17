/**
 * `WebsiteSourcePort` (Issue #1943) — the capability `website_engagement`
 * PROVIDES (`website_source`) and `crm_leads` consumes: "does this website
 * source exist for this tenant?"
 *
 * `crm_leads` keeps a rule per website source (`awcms_crm_lead_intake_rules`)
 * and the rule's `source_ref` is a bare uuid with no foreign key, because the
 * two modules are separate and only meet through events and ports. A rule that
 * names a source of another tenant (or no source at all) would stay inert
 * today, but it is an attacker-controlled reference that a later change could
 * start trusting; the writer therefore refuses it up front through this port
 * instead of importing `website_engagement`.
 *
 * Same neutral-ground rule as every other port here: this file imports NOTHING
 * from any module. The adapter
 * (`website-engagement/application/website-source-port-adapter.ts`) answers
 * from the module's own table, under the caller's tenant context (RLS), and the
 * routes of the consumer compose it.
 */
export type WebsiteSourcePort = {
  /**
   * `true` only when `sourceId` is a website source of `tenantId` that is not
   * deleted and not revoked. An unknown id, another tenant's id and a
   * malformed id all answer `false`, indistinguishably. `tx` must already be
   * scoped to `tenantId`. A database error throws: it is never read as
   * "exists".
   */
  websiteSourceExists(
    tx: Bun.SQL,
    input: { tenantId: string; sourceId: string }
  ): Promise<boolean>;
};
