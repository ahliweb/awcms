/**
 * The declared sources of files, and one bounded call to one of them (Issue
 * #2342; the contract is `_shared/whatsapp-attachment-contract.ts`).
 */
import { requireExtensionPointModules } from "../../_shared/extension-point-source";
import type { ModuleWhatsappAttachmentSource } from "../../_shared/whatsapp-attachment-contract";
import { callExtension, isModuleSwitchedOff } from "./whatsapp-extension-call";

export const WHATSAPP_ATTACHMENT_FETCH_TIMEOUT_MS = 20_000;

export type DeclaredWhatsappAttachmentSource = {
  moduleKey: string;
  source: ModuleWhatsappAttachmentSource;
};

export function declaredWhatsappAttachmentSources(): DeclaredWhatsappAttachmentSource[] {
  return requireExtensionPointModules("WhatsApp attachment sources").flatMap(
    (module) =>
      (module.whatsappAttachmentSources ?? []).map((source) => ({
        moduleKey: module.key,
        source
      }))
  );
}

export type WhatsappAttachmentFetchResult =
  | { kind: "file"; bytes: Uint8Array }
  /** Gone, not declared any more, or its module is switched off: the message ends. */
  | { kind: "unavailable" }
  /** Threw or took too long: the message waits. Only the name of the error is kept, its text may name the file. */
  | { kind: "error"; errorName: string };

export async function fetchWhatsappAttachment(
  sql: Bun.SQL,
  declared: readonly DeclaredWhatsappAttachmentSource[],
  input: {
    tenantId: string;
    sourceKey: string;
    reference: string;
    maxBytes: number;
    timeoutMs: number;
  }
): Promise<WhatsappAttachmentFetchResult> {
  const { tenantId } = input;
  const found = declared.find(({ source }) => source.key === input.sourceKey);

  if (!found || (await isModuleSwitchedOff(sql, tenantId, found.moduleKey))) {
    return { kind: "unavailable" };
  }

  const fetched = await callExtension(
    sql,
    { tenantId, key: input.sourceKey, timeoutMs: input.timeoutMs },
    (given) =>
      found.source.fetch({
        tenantId,
        reference: input.reference,
        maxBytes: input.maxBytes,
        ...given
      })
  );

  if (!fetched.ok) return { kind: "error", errorName: fetched.errorName };
  if (fetched.value === null) return { kind: "unavailable" };

  return fetched.value instanceof Uint8Array
    ? { kind: "file", bytes: fetched.value }
    : { kind: "error", errorName: "NotBytes" };
}
