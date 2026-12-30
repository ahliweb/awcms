/**
 * Which leads hold their records because the processing of a linked person is
 * restricted (Issue #2463, ADR-0203). `crm_follow_up` reads no lead table
 * (ADR-0183 section 3), so `crm_leads` answers.
 */
export type CrmLeadRestrictionHoldPort = {
  /**
   * The leads linked to a restricted person, the leads they were merged into,
   * and the leads merged into them (one step each way). Call it in the
   * transaction that deletes, under the tenant's shared retention lock. It
   * throws when it cannot be answered: delete nothing then.
   */
  listHeldLeadIds(tx: Bun.SQL, tenantId: string): Promise<string[]>;
};
