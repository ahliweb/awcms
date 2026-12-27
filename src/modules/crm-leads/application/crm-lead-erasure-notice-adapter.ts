/**
 * The `CrmLeadPort` adapter for the ONE job that tells people before the
 * retention sweep erases their data (Issue #2378, ADR-0153 addendum of 27
 * December 2026; owner decisions of the same day).
 *
 * It is the only adapter that answers `listLeadsNearingErasure`, and that is all
 * it can decrypt: it holds the encryption ring and not the lookup ring, and its
 * `resolveContactDestination` stays without a key. Which leads it can see at all
 * is decided in the database (`sql/1080`): the ones the sweep erases within 96
 * hours, of the transaction's tenant, with no legal hold.
 *
 * A file of its own, for the same reason as `crm-lead-contact-port-adapter.ts`:
 * `tests/crm-leads-erasure-notice.test.ts` holds the list of the files that may
 * import it, and the job among them is the only one given the key.
 */
import {
  FieldEncryptionError,
  decryptFieldToString,
  type KeyRing
} from "../../../lib/security/field-encryption";
import type {
  CrmLeadNearingErasure,
  CrmLeadPort,
  CrmLeadsNearingErasure
} from "../../_shared/ports/crm-lead-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { resolveCrmLeadsEncryptionRingUnchecked } from "../domain/crm-leads-config";
import {
  CONTACT_POINT_AAD_PURPOSE,
  CRM_LEADS_MODULE_KEY
} from "../domain/crm-leads-constants";
import { isUuid } from "../domain/crm-leads-validation";
import { createCrmLeadPortAdapter } from "./crm-lead-port-adapter";

/** `sql/1080` holds the same number. */
const MAX_PAGE = 100;

/** ISO 8601 in UTC with the database's microseconds, as the query below writes it. */
function isCursorTime(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(text)) return false;

  const time = new Date(text);

  // A 30 February has the form and is no date.
  return (
    !Number.isNaN(time.getTime()) &&
    time.toISOString().slice(0, 19) === text.slice(0, 19)
  );
}

type Row = {
  lead_id: string;
  action: CrmLeadNearingErasure["action"];
  due_text: string;
  overdue: boolean;
  contact_point_id: string | null;
  value_encrypted: string | null;
  live_phone_count: number;
};

function destinationOf(
  row: Row,
  tenantId: string,
  ring: KeyRing
): Pick<CrmLeadNearingErasure, "destination" | "noDestinationReason"> {
  if (row.contact_point_id === null || row.value_encrypted === null) {
    return { destination: null, noDestinationReason: "no_live_phone" };
  }

  try {
    return {
      destination: {
        contactPointId: row.contact_point_id,
        kind: "phone",
        value: decryptFieldToString(
          row.value_encrypted,
          {
            purpose: CONTACT_POINT_AAD_PURPOSE,
            tenantId,
            rowId: row.contact_point_id
          },
          ring
        )
      },
      noDestinationReason: null
    };
  } catch (error) {
    // One damaged value must not keep the others from being told.
    if (error instanceof FieldEncryptionError) {
      return { destination: null, noDestinationReason: "undecryptable" };
    }

    throw error;
  }
}

async function listLeadsNearingErasure(
  tx: Bun.SQL,
  tenantId: string,
  { after, limit }: Parameters<CrmLeadPort["listLeadsNearingErasure"]>[2],
  ring: KeyRing
): Promise<CrmLeadsNearingErasure> {
  if (
    !Number.isInteger(limit) ||
    (after && (!isCursorTime(after.dueAt) || !isUuid(after.leadId)))
  ) {
    return { ok: false, reason: "input_invalid" };
  }

  const size = Math.min(Math.max(limit, 1), MAX_PAGE);
  const rows = (await tx`
    SELECT lead_id, action,
           to_char(due_at AT TIME ZONE INTERVAL '0',
                   'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS due_text,
           due_at <= now() AS overdue, contact_point_id, value_encrypted,
           live_phone_count
    FROM awcms_crm_lead_erasure_notice_due(
      ${tenantId}, ${size}, ${after?.dueAt ?? null}::timestamptz,
      ${after?.leadId ?? null}::uuid)
  `) as Row[];
  const leads = rows.map((row) => ({
    leadId: row.lead_id,
    action: row.action,
    // From the text: its form does not depend on the session's DateStyle.
    dueAt: new Date(row.due_text),
    overdue: row.overdue,
    ...destinationOf(row, tenantId, ring),
    livePhoneCount: row.live_phone_count
  }));
  const last = rows.at(-1);

  if (last) {
    const count = (test: (lead: CrmLeadNearingErasure) => boolean) =>
      leads.filter(test).length;

    // Counts only: no lead id, no contact point id, no value.
    await recordAuditEvent(tx, {
      tenantId,
      moduleKey: CRM_LEADS_MODULE_KEY,
      action: "crm_leads.lead.erasure_notice_listed",
      resourceType: "lead",
      severity: "info",
      message: `${leads.length} lead(s) whose personal data is erased within 96 hours were listed for a notice.`,
      attributes: {
        anonymize: count((lead) => lead.action === "anonymize"),
        anonymizeMerged: count((lead) => lead.action === "anonymize_merged"),
        eraseIdentity: count((lead) => lead.action === "erase_identity"),
        withDestination: count((lead) => lead.destination !== null),
        withoutDestination: count(
          (lead) => lead.noDestinationReason === "no_live_phone"
        ),
        undecryptable: count(
          (lead) => lead.noDestinationReason === "undecryptable"
        ),
        overdue: count((lead) => lead.overdue)
      }
    });
  }

  return {
    ok: true,
    leads,
    next:
      last && rows.length === size
        ? { dueAt: last.due_text, leadId: last.lead_id }
        : null
  };
}

export function createCrmLeadErasureNoticeAdapter(): CrmLeadPort {
  const ring = resolveCrmLeadsEncryptionRingUnchecked();

  return {
    ...createCrmLeadPortAdapter(),
    listLeadsNearingErasure: async (tx, tenantId, request) =>
      ring.ok
        ? listLeadsNearingErasure(tx, tenantId, request, ring)
        : { ok: false, reason: "keys_unavailable" }
  };
}
