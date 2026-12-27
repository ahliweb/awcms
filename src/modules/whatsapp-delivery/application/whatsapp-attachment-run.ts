/**
 * The second half of `whatsapp:dispatch`: messages with a file (Issue #2342).
 *
 * A file takes seconds where a text takes milliseconds, so files are sent only
 * after the texts of ALL tenants, one at a time, and no new one is started when
 * the time of the run is over. What is left waits for the next run.
 *
 * The next run of the job, texts included, starts only when this one ended. So
 * the budget is half a minute: usual files are done before the next minute. One
 * slow file started at the end can still take about 100 seconds more.
 */
import {
  dispatchWhatsappQueue,
  type DispatchWhatsappQueueOptions,
  type DispatchWhatsappQueueResult,
  type WhatsappAttachmentPhase
} from "./whatsapp-dispatch";
import {
  declaredWhatsappAttachmentSources,
  WHATSAPP_ATTACHMENT_FETCH_TIMEOUT_MS,
  type DeclaredWhatsappAttachmentSource
} from "./whatsapp-attachment-sources";

export const WHATSAPP_ATTACHMENT_RUN_BUDGET_MS = 30_000;

export type DispatchWhatsappAttachmentsOptions = Omit<
  DispatchWhatsappQueueOptions,
  "attachments" | "limit"
> & {
  /** Omitted: what the modules declare. */
  attachmentSources?: readonly DeclaredWhatsappAttachmentSource[];
  runBudgetMs?: number;
  fetchTimeoutMs?: number;
  onResult?: (result: DispatchWhatsappQueueResult) => void;
  /** A tenant whose pass threw is left out of the rest of the run. Omitted: the error is thrown. */
  onTenantError?: (tenantId: string, error: unknown) => Promise<void>;
};

export async function dispatchWhatsappAttachments(
  sql: Bun.SQL,
  tenantIds: readonly string[],
  options: DispatchWhatsappAttachmentsOptions = {}
): Promise<void> {
  const {
    attachmentSources,
    runBudgetMs = WHATSAPP_ATTACHMENT_RUN_BUDGET_MS,
    fetchTimeoutMs = WHATSAPP_ATTACHMENT_FETCH_TIMEOUT_MS,
    onResult,
    onTenantError,
    ...dispatchOptions
  } = options;
  const began = performance.now();
  const attachments: Omit<WhatsappAttachmentPhase, "failedSources"> = {
    sources: attachmentSources ?? declaredWhatsappAttachmentSources(),
    fetchTimeoutMs,
    hungSources: new Set(),
    pausedSenders: new Set(),
    isOver: () => performance.now() - began >= runBudgetMs
  };
  // A source that threw is left alone for that tenant only: what one tenant's
  // files do to it says nothing about another's (Issue #2395). One that hangs is
  // left alone by the whole run (`hungSources`), or two waits would use it up.
  const failedSources = new Map(
    tenantIds.map((tenantId) => [tenantId, new Set<string>()])
  );
  // Another tenant starts each run, so a busy one cannot always be first.
  const start = Math.floor(Math.random() * tenantIds.length);
  let waiting = [...tenantIds.slice(start), ...tenantIds.slice(0, start)];

  while (waiting.length > 0 && !attachments.isOver()) {
    const busy: string[] = [];

    for (const tenantId of waiting) {
      if (attachments.isOver()) return;

      try {
        const result = await dispatchWhatsappQueue(sql, tenantId, {
          ...dispatchOptions,
          attachments: {
            ...attachments,
            failedSources: failedSources.get(tenantId)!
          }
        });

        onResult?.(result);

        if (result.claimed > 0) busy.push(tenantId);
      } catch (error) {
        // tx-swallow-ok: a pooled client, not a transaction; reported by the caller.
        if (!onTenantError) throw error;

        await onTenantError(tenantId, error);
      }
    }

    waiting = busy;
  }
}
