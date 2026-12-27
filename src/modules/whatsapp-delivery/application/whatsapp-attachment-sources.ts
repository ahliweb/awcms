/**
 * The declared sources of files, and one bounded call to one of them (Issue
 * #2342; the contract is `_shared/whatsapp-attachment-contract.ts`).
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { withTimeout } from "../../../lib/integration/timeout";
import { requireExtensionPointModules } from "../../_shared/extension-point-source";
import type { ModuleWhatsappAttachmentSource } from "../../_shared/whatsapp-attachment-contract";

export const WHATSAPP_ATTACHMENT_FETCH_TIMEOUT_MS = 20_000;
const SOURCE_STATEMENT_TIMEOUT_MS = 10_000;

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

  if (!found) return { kind: "unavailable" };

  const runInTenant = <T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> =>
    withTenantOrThrow(
      sql,
      tenantId,
      async (tx) => {
        await tx`
          SELECT set_config('statement_timeout', ${`${SOURCE_STATEMENT_TIMEOUT_MS}ms`}, true)
        `;

        return fn(tx);
      },
      { workClass: "background_sync" }
    );
  // No row means the module was never switched off.
  const off = await runInTenant(
    async (tx) =>
      (await tx`
        SELECT 1 FROM awcms_tenant_modules
        WHERE tenant_id = ${tenantId} AND module_key = ${found.moduleKey}
          AND NOT enabled
      `) as unknown[]
  );

  if (off.length > 0) return { kind: "unavailable" };

  const controller = new AbortController();

  try {
    const bytes = await withTimeout(
      // In an async function, so that a source that throws at once is caught too.
      (async () =>
        found.source.fetch({
          tenantId,
          reference: input.reference,
          maxBytes: input.maxBytes,
          signal: controller.signal,
          runInTenant: async (fn) => {
            controller.signal.throwIfAborted();

            return runInTenant(fn);
          }
        }))(),
      input.timeoutMs,
      input.sourceKey
    );

    if (bytes === null) return { kind: "unavailable" };

    return bytes instanceof Uint8Array
      ? { kind: "file", bytes }
      : { kind: "error", errorName: "NotBytes" };
  } catch (error) {
    // tx-swallow-ok: the source ran outside a transaction; its own short ones
    // have ended by themselves.
    return {
      kind: "error",
      errorName:
        error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name)
          ? error.name
          : "unknown"
    };
  } finally {
    controller.abort();
  }
}
