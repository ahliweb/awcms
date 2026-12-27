/**
 * The name a registered template has at Meta, per WhatsApp Business Account
 * (Issue #2254, `sql/1060`): what an operator reads, sets and removes. The rule
 * that uses it is `resolveMetaTemplateIdentity`.
 *
 * Runs as `awcms_app` in a tenant-scoped transaction under FORCE RLS.
 */
import {
  decideMetaSend,
  type MetaTemplateCategory,
  type MetaTemplateStatus
} from "../domain/meta-cloud-policy";
import {
  acceptsMetaTemplateIdentity,
  getWhatsappTemplate,
  type MetaTemplateIdentity
} from "../domain/whatsapp-templates";
import {
  META_LIST_LIMIT,
  resolveWabaExternalId
} from "./whatsapp-meta-directory";

export type MetaTemplateIdentityView = {
  containerAccountId: string;
  templateKey: string;
  name: string;
  language: string;
  /** What is recorded for this name on this WABA. `null`: nothing, so it is not approved. */
  approval: {
    providerStatus: MetaTemplateStatus;
    category: MetaTemplateCategory;
  } | null;
  /** Whether a message of this template could go out under this name now. */
  sendable: boolean;
  updatedAt: string;
};

type IdentityRow = {
  container_account_id: string;
  template_key: string;
  template_name: string;
  language: string;
  provider_status: MetaTemplateStatus | null;
  category: MetaTemplateCategory | null;
  updated_at: Date | string;
};

function toView(row: IdentityRow): MetaTemplateIdentityView {
  const template = getWhatsappTemplate(row.template_key);
  const approval =
    row.provider_status !== null && row.category !== null
      ? { status: row.provider_status, category: row.category }
      : null;

  return {
    containerAccountId: row.container_account_id,
    templateKey: row.template_key,
    name: row.template_name,
    language: row.language,
    approval: approval && {
      providerStatus: approval.status,
      category: approval.category
    },
    sendable:
      template !== undefined &&
      acceptsMetaTemplateIdentity(template) &&
      decideMetaSend({
        purpose: template.purpose,
        hasProviderTemplate: true,
        approval,
        windowOpen: false
      }).ok,
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

/** Rows of WABAs that have a live account of this tenant, as `listMetaTemplates`. */
export async function listMetaTemplateIdentities(
  tx: Bun.SQL,
  tenantId: string,
  only?: { containerAccountId: string; templateKey: string }
): Promise<{ items: MetaTemplateIdentityView[]; truncated: boolean }> {
  const rows = (await tx`
    SELECT a.id AS container_account_id, i.template_key, i.template_name,
           i.language, t.provider_status, t.category, i.updated_at
    FROM awcms_whatsapp_meta_template_identities i
    JOIN awcms_channel_accounts a
      ON a.tenant_id = i.tenant_id AND a.external_id = i.waba_external_id
     AND a.provider = 'whatsapp_cloud' AND a.account_kind = 'waba'
     AND a.deleted_at IS NULL
    LEFT JOIN awcms_whatsapp_meta_templates t
      ON t.tenant_id = i.tenant_id AND t.waba_external_id = i.waba_external_id
     AND t.template_name = i.template_name AND t.language = i.language
    WHERE i.tenant_id = ${tenantId}
      AND (${only?.containerAccountId ?? null}::uuid IS NULL
           OR a.id = ${only?.containerAccountId ?? null}::uuid)
      AND (${only?.templateKey ?? null}::text IS NULL
           OR i.template_key = ${only?.templateKey ?? null}::text)
    ORDER BY a.id, i.template_key
    LIMIT ${META_LIST_LIMIT + 1}
  `) as IdentityRow[];

  return {
    items: rows.slice(0, META_LIST_LIMIT).map(toView),
    truncated: rows.length > META_LIST_LIMIT
  };
}

export type SetMetaTemplateIdentityOutcome =
  | {
      outcome: "set";
      identity: MetaTemplateIdentityView;
      previous: MetaTemplateIdentity | null;
    }
  | {
      outcome:
        "container_not_found" | "template_unknown" | "template_not_supported";
    };

export async function setMetaTemplateIdentity(
  tx: Bun.SQL,
  tenantId: string,
  actor: string,
  input: {
    containerAccountId: string;
    templateKey: string;
    name: string;
    language: string;
  }
): Promise<SetMetaTemplateIdentityOutcome> {
  const wabaId = await resolveWabaExternalId(
    tx,
    tenantId,
    input.containerAccountId
  );

  if (!wabaId) return { outcome: "container_not_found" };

  const template = getWhatsappTemplate(input.templateKey);

  if (!template) return { outcome: "template_unknown" };
  if (!acceptsMetaTemplateIdentity(template)) {
    return { outcome: "template_not_supported" };
  }

  const previous = (await tx`
    SELECT template_name AS name, language
    FROM awcms_whatsapp_meta_template_identities
    WHERE tenant_id = ${tenantId} AND waba_external_id = ${wabaId}
      AND template_key = ${input.templateKey}
    FOR UPDATE
  `) as MetaTemplateIdentity[];

  await tx`
    INSERT INTO awcms_whatsapp_meta_template_identities
      (tenant_id, waba_external_id, template_key, template_name, language,
       updated_by)
    VALUES (${tenantId}, ${wabaId}, ${input.templateKey}, ${input.name},
            ${input.language}, ${actor})
    ON CONFLICT ON CONSTRAINT awcms_whatsapp_meta_template_identities_key
    DO UPDATE SET template_name = EXCLUDED.template_name,
                  language = EXCLUDED.language,
                  updated_by = EXCLUDED.updated_by,
                  updated_at = now()
  `;

  const { items } = await listMetaTemplateIdentities(tx, tenantId, input);

  return {
    outcome: "set",
    identity: items[0]!,
    previous: previous[0] ?? null
  };
}

export type RemoveMetaTemplateIdentityOutcome =
  | { outcome: "removed"; previous: MetaTemplateIdentity | null }
  | { outcome: "container_not_found" };

/** Back to the name the module declares. `previous: null`: there was no row. */
export async function removeMetaTemplateIdentity(
  tx: Bun.SQL,
  tenantId: string,
  input: { containerAccountId: string; templateKey: string }
): Promise<RemoveMetaTemplateIdentityOutcome> {
  const wabaId = await resolveWabaExternalId(
    tx,
    tenantId,
    input.containerAccountId
  );

  if (!wabaId) return { outcome: "container_not_found" };

  const rows = (await tx`
    DELETE FROM awcms_whatsapp_meta_template_identities
    WHERE tenant_id = ${tenantId} AND waba_external_id = ${wabaId}
      AND template_key = ${input.templateKey}
    RETURNING template_name AS name, language
  `) as MetaTemplateIdentity[];

  return { outcome: "removed", previous: rows[0] ?? null };
}
