/**
 * One bounded call from a job of this module into another module's code: a file
 * source (Issue #2342) or a media receiver (Issue #2359).
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { withTimeout } from "../../../lib/integration/timeout";

const STATEMENT_TIMEOUT_MS = 10_000;

export type RunInTenant = <T>(fn: (tx: Bun.SQL) => Promise<T>) => Promise<T>;

function tenantRunner(sql: Bun.SQL, tenantId: string): RunInTenant {
  return (fn) =>
    withTenantOrThrow(
      sql,
      tenantId,
      async (tx) => {
        await tx`
          SELECT set_config('statement_timeout', ${`${STATEMENT_TIMEOUT_MS}ms`}, true)
        `;

        return fn(tx);
      },
      { workClass: "background_sync" }
    );
}

/** Whether the tenant switched one of these modules off. No row means never. */
export async function hasSwitchedOff(
  tx: Bun.SQL,
  tenantId: string,
  moduleKeys: readonly string[]
): Promise<boolean> {
  const off = (await tx`
    SELECT 1 FROM awcms_tenant_modules
    WHERE tenant_id = ${tenantId} AND NOT enabled
      AND module_key = ANY(string_to_array(${moduleKeys.join(",")}, ','))
    LIMIT 1
  `) as unknown[];

  return off.length > 0;
}

/** The same in a transaction of its own. */
export function isModuleSwitchedOff(
  sql: Bun.SQL,
  tenantId: string,
  ...moduleKeys: string[]
): Promise<boolean> {
  return tenantRunner(
    sql,
    tenantId
  )((tx) => hasSwitchedOff(tx, tenantId, moduleKeys));
}

export type ExtensionCallResult<T> =
  | { ok: true; value: T }
  /** Threw or took too long. Only the name of the error is kept: its text may name a person or a file. */
  | { ok: false; errorName: string };

/** Outside any transaction. After the time is over the module can no longer start one either. */
export async function callExtension<T>(
  sql: Bun.SQL,
  input: {
    tenantId: string;
    key: string;
    timeoutMs: number;
    /** Runs first in each transaction the module opens. Throw, and it does not start. */
    beforeWork?: (tx: Bun.SQL) => Promise<void>;
  },
  call: (given: { signal: AbortSignal; runInTenant: RunInTenant }) => Promise<T>
): Promise<ExtensionCallResult<T>> {
  const controller = new AbortController();
  const runInTenant = tenantRunner(sql, input.tenantId);

  try {
    const value = await withTimeout(
      // In an async function, so that a call that throws at once is caught too.
      (async () =>
        call({
          signal: controller.signal,
          runInTenant: async (fn) => {
            controller.signal.throwIfAborted();

            return runInTenant(async (tx) => {
              await input.beforeWork?.(tx);

              return fn(tx);
            });
          }
        }))(),
      input.timeoutMs,
      input.key
    );

    return { ok: true, value };
  } catch (error) {
    // tx-swallow-ok: the module ran outside a transaction; its own short ones
    // have ended by themselves.
    return {
      ok: false,
      errorName:
        error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name)
          ? error.name
          : "unknown"
    };
  } finally {
    controller.abort();
  }
}
