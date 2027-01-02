/**
 * Suppression list read/write (Issue #499, epic #492). The table itself
 * (`awcms_email_suppression_list`) and its `suppression.{read,create,
 * delete}` permissions were seeded back in migration 020 (Issue #494) for
 * `announcement-directory.ts` (#497) and the dispatcher (#495) to *read*
 * from — this is the first code that *writes* to it via an admin surface.
 * Never stores or returns a raw recipient address: only `recipient_hash`
 * (lookup key, KEYED since Issue #1663, ADR-0179) and `recipient_masked`
 * (display only, `maskIdentifierValue`) — same pattern the announcement
 * directory's own read path already relies on.
 *
 * ## One address, up to (ring size + 1) stored forms
 *
 * A row written before #1663 carries the unkeyed hash, a row written under an
 * older ring key carries that key's value, and a new row carries the active
 * key's. Every LOOKUP therefore matches every form
 * ({@link EmailRecipientHashes.all}); every WRITE writes the active key's form
 * and, when it finds the address already listed under another form, rewrites
 * that row under the active key in the same transaction (upgrade on touch,
 * ADR-0179 section 4.2), so an old key can be retired as soon as its rows are
 * touched. A suppression has no cut-off: an untouched row stays as it is.
 *
 * ## The cancel-on-suppress guard (ADR-0179 section 4.4)
 *
 * `email:dispatch` holds no key and re-checks a queued message by comparing the
 * hash the message carries with the hash a suppression carries. That equality is
 * only a proof while one address has ONE form, so the transaction that adds or
 * rewrites a suppression also marks `suppressed` every still-queued message of
 * the address under ANY form that the suppression blocks
 * ({@link suppressQueuedMessages}, the same purpose rule the dispatcher uses),
 * and every enqueue checks every form. The dispatcher's equality stays as the
 * backstop behind them.
 *
 * `fetchSuppressionIndex` (the dispatcher's read) lives in `suppression-index.ts`,
 * which imports nothing from the ring.
 */
import {
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../../profile-identity/domain/identifier";
import {
  emailRecipientHashKeyId,
  emailRecipientHashListParam,
  requireEmailRecipientRing,
  buildEmailRecipientHashes,
  type EmailRecipientForms
} from "../domain/email-recipient-hash";
import type { SuppressionReason } from "../domain/suppression-validation";
import {
  suppressionBlocksPurpose,
  type EmailPurposeForSuppression,
  type SuppressionFacts,
  type SuppressionSource
} from "../domain/suppression-policy";

export type SuppressionEntry = {
  id: string;
  recipientMasked: string;
  reason: SuppressionReason;
  /** Issue #1161: `operator` (entered by hand) or `provider_report` (a confirmed, unauthenticated provider event). */
  source: SuppressionSource;
  createdBy: string | null;
  createdAt: string;
};

type SuppressionRow = {
  id: string;
  recipient_masked: string;
  reason: SuppressionReason;
  source: SuppressionSource;
  created_by: string | null;
  created_at: Date;
};

function toView(row: SuppressionRow): SuppressionEntry {
  return {
    id: row.id,
    recipientMasked: row.recipient_masked,
    reason: row.reason,
    source: row.source,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString()
  };
}

/**
 * The recipient hashes that may NOT receive mail of `purpose` (Issue #1161,
 * ADR-0151 section 4), used at enqueue by `announcement-directory.ts`,
 * `direct-address-notification.ts` and `email-test-send.ts`. The purpose is
 * required on purpose: a security message must not be held back by a marketing
 * opt-out or by an unauthenticated provider report, and a caller that does not
 * say which mail it is sending cannot get that right.
 *
 * `candidates` are the hash forms the caller is actually sending to (every ring
 * key and the pre-#1663 unkeyed value of each address, ADR-0179 section 4.3),
 * and they are filtered IN THE DATABASE. The answer only ever concerns those
 * addresses, so reading the tenant's whole suppression list to test two or
 * three hashes made one transactional mail cost O(suppressions): a tenant whose
 * bounces and unsubscribes have accumulated paid for every one of them on every
 * invitation and security notice. The dispatcher's read carried the same cost
 * and was narrowed the same way by Issue #2062: a pass amortized it over the
 * <=25 rows it claims and often over one, so calling that amortized was too
 * generous. `fetchSuppressionIndex` now filters on the claimed rows' own
 * `to_address_hash`.
 *
 * An empty `candidates` means there is nothing to ask about, so no row can
 * match and the query is skipped.
 */
export async function fetchSuppressedRecipientHashes(
  tx: Bun.SQL,
  tenantId: string,
  purpose: EmailPurposeForSuppression,
  candidates: readonly string[]
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set();

  // One text parameter, not an array binding: `emailRecipientHashListParam`
  // owns that shape and the invariant it rests on (a hash is `keyId:hex` or 64
  // hex, so it can never carry a comma). Reused rather than re-joined here, so
  // the invariant keeps one home.
  const listParam = emailRecipientHashListParam({ all: candidates });
  const rows = (await tx`
    SELECT recipient_hash, reason, source
    FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId}
      AND recipient_hash = ANY(string_to_array(${listParam}, ','))
  `) as {
    recipient_hash: string;
    reason: SuppressionReason;
    source: SuppressionSource;
  }[];

  const blocked = new Set<string>();

  for (const row of rows) {
    const facts: SuppressionFacts = {
      reason: row.reason,
      source: row.source
    };

    if (suppressionBlocksPurpose(facts, purpose)) {
      blocked.add(row.recipient_hash);
    }
  }

  return blocked;
}

/** `LIMIT 100`, newest first — same bounded-list convention as `listEmailTemplates` (low-cardinality admin data, no pagination cursor needed). */
export async function listSuppressions(
  tx: Bun.SQL,
  tenantId: string
): Promise<SuppressionEntry[]> {
  const rows = (await tx`
    SELECT id, recipient_masked, reason, source, created_by, created_at
    FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at DESC
    LIMIT 100
  `) as SuppressionRow[];

  return rows.map(toView);
}

export type SuppressionMatch = { id: string; reason: SuppressionReason };

export type CreateSuppressionResult =
  | {
      outcome: "created";
      entry: SuppressionEntry;
      /** Queued messages the cancel-on-suppress guard marked `suppressed` (audit attribute only). */
      cancelledMessages: number;
    }
  | {
      outcome: "already_suppressed";
      cancelledMessages: number;
      /** Every row of the address, under any hash form. */
      matches: SuppressionMatch[];
    }
  | { outcome: "ring_unavailable" };

/**
 * The per-tenant lock that serialises every WRITE to the suppression list: the
 * manual add, the provider-report path and the upgrade-on-touch (an UPDATE of
 * the row's hash). Held to the end of the transaction and re-entrant in it. It
 * makes "find the row under any form, then insert or rewrite" one decision, so
 * two concurrent writers cannot each see "not listed" under different forms and
 * both insert, nor both rewrite the same row. Always taken before any statement
 * on the table.
 */
export async function lockEmailSuppressions(
  tx: Bun.SQL,
  tenantId: string
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`email_suppressions:${tenantId}`}, 0))
  `;
}

/**
 * Marks `suppressed` every still-queued message of this tenant addressed to ANY
 * form of the address that the suppression blocks (ADR-0179 section 4.4). The
 * purpose rule is the dispatcher's own (`suppressionBlocksPurpose`): a
 * `security` message is left alone by an `unsubscribed` entry or a provider
 * report, exactly as it would be at send time. `sending`/`sent` rows are not
 * touched (the claim already happened; the dispatcher's own re-check and the
 * provider call are past this guard's reach, as before). Returns how many.
 */
export async function suppressQueuedMessages(
  tx: Bun.SQL,
  tenantId: string,
  hashes: Pick<EmailRecipientForms, "all">,
  facts: readonly SuppressionFacts[]
): Promise<number> {
  const blocksSecurity = facts.some((entry) =>
    suppressionBlocksPurpose(entry, "security")
  );
  const blocksAnything = facts.some((entry) =>
    suppressionBlocksPurpose(entry, "transactional")
  );

  if (!blocksAnything) return 0;

  const rows = (await tx`
    UPDATE awcms_email_messages
    SET status = 'suppressed', next_attempt_at = null,
        last_error = 'Recipient is on the suppression list.'
    WHERE tenant_id = ${tenantId}
      AND to_address_hash = ANY(string_to_array(${emailRecipientHashListParam(hashes)}, ','))
      AND status IN ('queued', 'retry_wait')
      AND (purpose <> 'security' OR ${blocksSecurity}::boolean)
    RETURNING id
  `) as { id: string }[];

  return rows.length;
}

export type SuppressionUpsert = {
  tenantId: string;
  /** Every form of the address; the ACTIVE key's is what a new or upgraded row carries. */
  hashes: EmailRecipientForms;
  masked: string;
  reason: SuppressionReason;
  /** `null` only on the automatic provider path. */
  createdBy: string | null;
  source: SuppressionSource;
  providerEventId: string | null;
};

export type SuppressionUpsertResult = {
  id: string;
  /** `true` when a row was inserted; `false` when the address was already listed under some form. */
  created: boolean;
  /** The rows already listed for the address; empty when one was inserted. */
  matches: SuppressionMatch[];
  /** `true` when an existing row was rewritten under the active key (upgrade on touch). */
  upgraded: boolean;
  /** Queued messages marked `suppressed` by the cancel-on-suppress guard. */
  cancelledMessages: number;
  masked: string;
  reason: SuppressionReason;
  source: SuppressionSource;
  createdBy: string | null;
  createdAt: Date;
};

type ListedRow = {
  id: string;
  recipient_hash: string;
  recipient_masked: string;
  reason: SuppressionReason;
  source: SuppressionSource;
  created_by: string | null;
  created_at: Date;
};

/**
 * The ONE write path of the suppression list for a known address (manual add,
 * operator-confirmed and automatic provider reports). With the raw address in
 * hand the caller passes every form of its hash; this finds the address under
 * any of them, inserts under the active key when it is not listed, rewrites an
 * old-form row under the active key when it is, and runs the cancel-on-suppress
 * guard. Never writes an unkeyed value.
 */
export async function upsertSuppressionForAddress(
  tx: Bun.SQL,
  input: SuppressionUpsert
): Promise<SuppressionUpsertResult> {
  const { tenantId, hashes } = input;
  const listParam = emailRecipientHashListParam(hashes);

  await lockEmailSuppressions(tx, tenantId);

  const existing = (await tx`
    SELECT id, recipient_hash, recipient_masked, reason, source, created_by,
           created_at
    FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId}
      AND recipient_hash = ANY(string_to_array(${listParam}, ','))
    ORDER BY created_at, id
  `) as ListedRow[];

  if (existing.length === 0) {
    const inserted = (await tx`
      INSERT INTO awcms_email_suppression_list
        (tenant_id, recipient_hash, recipient_masked, reason, created_by,
         source, provider_event_id)
      VALUES
        (${tenantId}, ${hashes.primary}, ${input.masked}, ${input.reason},
         ${input.createdBy}, ${input.source}, ${input.providerEventId})
      ON CONFLICT (tenant_id, recipient_hash) DO NOTHING
      RETURNING id, created_at
    `) as { id: string; created_at: Date }[];
    const row = inserted[0];

    // Unreachable under the lock above; if it ever happens the address IS
    // listed, which is the safe reading.
    if (!row) {
      const raced = (await tx`
        SELECT id, created_at FROM awcms_email_suppression_list
        WHERE tenant_id = ${tenantId} AND recipient_hash = ${hashes.primary}
      `) as { id: string; created_at: Date }[];

      return {
        id: raced[0]!.id,
        created: false,
        matches: [{ id: raced[0]!.id, reason: input.reason }],
        upgraded: false,
        cancelledMessages: await suppressQueuedMessages(tx, tenantId, hashes, [
          { reason: input.reason, source: input.source }
        ]),
        masked: input.masked,
        reason: input.reason,
        source: input.source,
        createdBy: input.createdBy,
        createdAt: raced[0]!.created_at
      };
    }

    return {
      id: row.id,
      created: true,
      matches: [],
      upgraded: false,
      cancelledMessages: await suppressQueuedMessages(tx, tenantId, hashes, [
        { reason: input.reason, source: input.source }
      ]),
      masked: input.masked,
      reason: input.reason,
      source: input.source,
      createdBy: input.createdBy,
      createdAt: row.created_at
    };
  }

  // Already listed under some form. Touched with the raw address in hand, so a
  // row that is not on the active key is rewritten (unless a row on the active
  // key already exists: the unique index would refuse a second, and that row
  // already does the work). The row keeps its id, reason and source.
  const onPrimary = existing.find(
    (row) => row.recipient_hash === hashes.primary
  );
  const keep = onPrimary ?? existing[0]!;
  let upgraded = false;

  if (!onPrimary) {
    const moved = (await tx`
      UPDATE awcms_email_suppression_list
      SET recipient_hash = ${hashes.primary}
      WHERE tenant_id = ${tenantId} AND id = ${keep.id}
        AND recipient_hash = ${keep.recipient_hash}
      RETURNING id
    `) as { id: string }[];

    upgraded = moved.length > 0;
  }

  return {
    id: keep.id,
    created: false,
    matches: existing.map((row) => ({ id: row.id, reason: row.reason })),
    upgraded,
    cancelledMessages: await suppressQueuedMessages(
      tx,
      tenantId,
      hashes,
      existing.map((row) => ({ reason: row.reason, source: row.source }))
    ),
    masked: keep.recipient_masked,
    reason: keep.reason,
    source: keep.source,
    createdBy: keep.created_by,
    createdAt: keep.created_at
  };
}

export async function createSuppression(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  recipient: string,
  reason: SuppressionReason
): Promise<CreateSuppressionResult> {
  const normalized = normalizeIdentifierValue("email", recipient);
  const ring = resolveRing();

  // Fail closed: no usable ring means no hash to write, and an unkeyed value is
  // never written for a new row (ADR-0179 section 4.5).
  if (ring === null) return { outcome: "ring_unavailable" };

  const result = await upsertSuppressionForAddress(tx, {
    tenantId,
    hashes: buildEmailRecipientHashes(tenantId, normalized, ring),
    masked: maskIdentifierValue(normalized),
    reason,
    createdBy: actorTenantUserId,
    source: "operator",
    providerEventId: null
  });

  if (!result.created) {
    return {
      outcome: "already_suppressed",
      cancelledMessages: result.cancelledMessages,
      matches: result.matches
    };
  }

  return {
    outcome: "created",
    cancelledMessages: result.cancelledMessages,
    entry: {
      id: result.id,
      recipientMasked: result.masked,
      reason: result.reason,
      source: result.source,
      createdBy: result.createdBy,
      createdAt: result.createdAt.toISOString()
    }
  };
}

/**
 * Puts a suppression back into a restored database (ADR-0210 section 7, Issue
 * #2437), inside the caller's transaction. The list carries the keyed hash of
 * the address and how far the suppression reaches, never the address or the
 * reason. It only adds or widens: a row that reaches as far already is left as
 * it is, and nothing is removed. The row gets the id and time of the first one.
 */
export async function replayEmailSuppression(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  entry: {
    id: string;
    recipientHash: string;
    blocksSecurity: boolean;
    suppressedAt: string;
  }
): Promise<"stopped" | "already" | "manual"> {
  const { recipientHash } = entry;

  // A hash under a key the application does not hold matches no address.
  const keyId = emailRecipientHashKeyId(recipientHash);

  if (!resolveRing()?.keys.some((key) => key.id === keyId)) return "manual";

  const facts: SuppressionFacts = {
    reason: entry.blocksSecurity ? "manual" : "unsubscribed",
    source: "operator"
  };

  await lockEmailSuppressions(tx, tenantId);

  const [row] = (await tx`
    SELECT id, reason, source FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId} AND recipient_hash = ${recipientHash}
    FOR UPDATE
  `) as ({ id: string } & SuppressionFacts)[];

  if (
    row &&
    (!entry.blocksSecurity || suppressionBlocksPurpose(row, "security"))
  ) {
    return "already";
  }

  if (row) {
    await tx`
      UPDATE awcms_email_suppression_list
      SET reason = ${facts.reason}, source = ${facts.source},
          provider_event_id = NULL
      WHERE tenant_id = ${tenantId} AND id = ${row.id}
    `;
  } else {
    await tx`
      INSERT INTO awcms_email_suppression_list
        (id, tenant_id, recipient_hash, recipient_masked, reason, created_by,
         source, created_at)
      VALUES
        (${entry.id}, ${tenantId}, ${recipientHash},
         'repeated after a restore', ${facts.reason}, ${actorTenantUserId},
         ${facts.source}, ${entry.suppressedAt}::timestamptz)
    `;
  }

  await suppressQueuedMessages(tx, tenantId, { all: [recipientHash] }, [facts]);

  return "stopped";
}

function resolveRing() {
  try {
    return requireEmailRecipientRing();
  } catch {
    return null;
  }
}

export async function deleteSuppression(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<SuppressionEntry | null> {
  const rows = (await tx`
    DELETE FROM awcms_email_suppression_list
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING id, recipient_masked, reason, source, created_by, created_at
  `) as SuppressionRow[];

  return rows[0] ? toView(rows[0]) : null;
}
