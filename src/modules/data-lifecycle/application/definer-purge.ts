/**
 * The calls of `executionMode: "definer"` (Issue #1397): a descriptor whose rows
 * only a SECURITY DEFINER function of a migration may delete. The functions hold
 * the condition, the age floor and the batch bound; this file only names them.
 * A `tenant` function takes the tenant first, a `global` one takes none.
 */
import type { HighVolumeTableDescriptor } from "../../_shared/module-contract";
import {
  DEFINER_COUNT_FUNCTION_PATTERN,
  DEFINER_HELD_COUNT_FUNCTION_PATTERN,
  DEFINER_LINKED_COUNT_FUNCTION_PATTERN,
  DEFINER_PURGE_FUNCTION_PATTERN
} from "../domain/lifecycle-registry";

const NAME_PATTERNS = {
  countFunction: DEFINER_COUNT_FUNCTION_PATTERN,
  purgeFunction: DEFINER_PURGE_FUNCTION_PATTERN,
  heldCountFunction: DEFINER_HELD_COUNT_FUNCTION_PATTERN,
  linkedCountFunction: DEFINER_LINKED_COUNT_FUNCTION_PATTERN
};

/** The one thing this file puts into SQL as text, so it is checked again here. */
function safeName(
  descriptor: HighVolumeTableDescriptor,
  kind: keyof typeof NAME_PATTERNS
): string {
  const name = descriptor.definerPurge?.[kind] ?? "";

  if (!NAME_PATTERNS[kind].test(name)) {
    throw new Error(
      `data-lifecycle: "${descriptor.key}" names no usable definerPurge.${kind}. Refusing to execute.`
    );
  }

  return name;
}

/** `$1..$n` for the values a function of this descriptor takes. */
function argumentsOf(
  descriptor: HighVolumeTableDescriptor,
  tenantId: string | null,
  rest: readonly unknown[]
): { placeholders: string; values: unknown[] } {
  if ((descriptor.scope === "tenant") !== (tenantId !== null)) {
    throw new Error(
      `data-lifecycle: "${descriptor.key}" is ${descriptor.scope}-scoped and was called ${tenantId === null ? "without" : "with"} a tenant.`
    );
  }

  const values = tenantId === null ? [...rest] : [tenantId, ...rest];

  return {
    placeholders: values.map((_, index) => `$${index + 1}`).join(", "),
    values
  };
}

async function callForCount(
  tx: Bun.SQL,
  name: string,
  call: { placeholders: string; values: unknown[] }
): Promise<number> {
  const rows = (await tx.unsafe(
    `SELECT ${name}(${call.placeholders}) AS count`,
    call.values
  )) as { count: number }[];

  return Number(rows[0]?.count ?? 0);
}

/** The rows a purge would delete now. Reads only. */
export function countDefinerEligible(
  tx: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string | null,
  cutoff: Date
): Promise<number> {
  return callForCount(
    tx,
    safeName(descriptor, "countFunction"),
    argumentsOf(descriptor, tenantId, [cutoff])
  );
}

/** An optional count of the descriptor; undefined when it declares none. */
function countDeclared(
  tx: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  kind: "heldCountFunction" | "linkedCountFunction",
  tenantId: string | null,
  cutoff: Date
): Promise<number | undefined> {
  if (descriptor.definerPurge?.[kind] === undefined) {
    return Promise.resolve(undefined);
  }

  return callForCount(
    tx,
    safeName(descriptor, kind),
    argumentsOf(descriptor, tenantId, [cutoff])
  );
}

/** Of the eligible rows, those the functions keep. Reads only. */
export async function countDefinerHeld(
  tx: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string | null,
  cutoff: Date
): Promise<number> {
  return (
    (await countDeclared(
      tx,
      descriptor,
      "heldCountFunction",
      tenantId,
      cutoff
    )) ?? 0
  );
}

/** Of the eligible rows, those of a linked table. Reads only. */
export function countDefinerLinked(
  tx: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string | null,
  cutoff: Date
): Promise<number | undefined> {
  return countDeclared(tx, descriptor, "linkedCountFunction", tenantId, cutoff);
}

/** Deletes one batch and returns how many rows went. */
export function purgeDefinerBatch(
  tx: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string | null,
  cutoff: Date
): Promise<number> {
  return callForCount(
    tx,
    safeName(descriptor, "purgeFunction"),
    argumentsOf(descriptor, tenantId, [cutoff, descriptor.batchLimit])
  );
}
