/**
 * Hands the messages of a verified Meta webhook to the modules that declared a
 * handler (Issue #2323; the contract is `_shared/whatsapp-inbound-contract.ts`).
 *
 * It never ends a handler from outside: a handler that still runs after its
 * transaction ended would write into whatever that connection does next. The
 * database stops a slow statement, and the time is checked after each handler.
 */
import type { ModuleDescriptor } from "../../_shared/module-contract";
import type {
  ModuleWhatsappInboundHandler,
  WhatsappInboundInput
} from "../../_shared/whatsapp-inbound-contract";

/** For ALL handlers of one webhook: it holds one of the few `background_sync` slots every tenant shares. */
export const WHATSAPP_INBOUND_BUDGET_MS = 2_000;
const LOCK_TIMEOUT_MS = 1_000;

export type DeclaredWhatsappInboundHandler = {
  moduleKey: string;
  handler: ModuleWhatsappInboundHandler;
};

export function declaredWhatsappInboundHandlers(
  modules: readonly ModuleDescriptor[]
): DeclaredWhatsappInboundHandler[] {
  return modules.flatMap((module) =>
    (module.whatsappInboundHandlers ?? []).map((handler) => ({
      moduleKey: module.key,
      handler
    }))
  );
}

/**
 * A handler failed. It carries no message and no `cause` of the original error:
 * either may hold what the customer wrote (PostgreSQL quotes the failing row).
 */
export class WhatsappInboundHandlerError extends Error {
  readonly errorName: string;
  readonly sqlState: string | null;

  constructor(
    readonly handlerKey: string,
    error: unknown
  ) {
    super(`The WhatsApp inbound handler "${handlerKey}" failed.`);
    this.name = "WhatsappInboundHandlerError";
    this.errorName =
      error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name)
        ? error.name
        : "unknown";
    this.sqlState =
      error instanceof Bun.SQL.PostgresError &&
      /^[0-9A-Z]{5}$/.test(error.errno ?? "")
        ? (error.errno ?? null)
        : null;
  }
}

class HandlerBudgetExceeded extends Error {
  override name = "HandlerBudgetExceeded";
}

export async function runWhatsappInboundHandlers(
  tx: Bun.SQL,
  declared: readonly DeclaredWhatsappInboundHandler[],
  input: WhatsappInboundInput
): Promise<{ handlersRun: number; handlersSkipped: number }> {
  if (declared.length === 0 || input.messages.length === 0) {
    return { handlersRun: 0, handlersSkipped: 0 };
  }

  // No row means the module was never switched off.
  const rows = (await tx`
    SELECT module_key FROM awcms_tenant_modules
    WHERE tenant_id = ${input.tenantId} AND NOT enabled
  `) as { module_key: string }[];
  const off = new Set(rows.map((row) => row.module_key));
  const enabled = declared.filter(({ moduleKey }) => !off.has(moduleKey));

  if (enabled.length > 0) {
    await tx`
      SELECT set_config('statement_timeout', ${String(WHATSAPP_INBOUND_BUDGET_MS)}, true),
             set_config('lock_timeout', ${String(LOCK_TIMEOUT_MS)}, true)
    `;
  }

  const began = performance.now();

  for (const { handler } of enabled) {
    try {
      // A copy each, so that none can change what the next one is given.
      await handler.handle(tx, structuredClone(input));

      // Fails when the handler hid a failed statement. PostgreSQL has given up
      // the transaction then, and this webhook must not be answered 200.
      await tx`SELECT 1`;

      if (performance.now() - began > WHATSAPP_INBOUND_BUDGET_MS) {
        throw new HandlerBudgetExceeded();
      }
    } catch (error) {
      throw new WhatsappInboundHandlerError(handler.key, error);
    }
  }

  return {
    handlersRun: enabled.length,
    handlersSkipped: declared.length - enabled.length
  };
}
