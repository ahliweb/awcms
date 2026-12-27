/**
 * Erases one WhatsApp recipient and keeps the ban on writing to them (Issue
 * #2341, ADR-0133 addendum of 2026-12-26).
 *
 * ## What stays, and why
 *
 * A suppression and a withdrawn consent keep their keyed hash: it is the only
 * thing that can refuse the next message, and without the key it says nothing
 * about the number. Their masked form goes. A consent that is still granted is
 * the opposite case: its hash would only ALLOW messages, so the row stays for
 * the count and is unlinked from the number.
 *
 * A finished message keeps its status, times, template and sender, and also its
 * `updated_at`: that is the clock of the queue purge, and an erasure must not
 * make the row live longer.
 *
 * ## Order of the row locks
 *
 * Consents, suppressions, attempts, messages, attempts again, windows, media
 * requests. A
 * withdrawal and a suppression take theirs in the same order. The queue purge
 * locks expired messages first, so the two can rarely deadlock: PostgreSQL then
 * ends one of them, nothing of it is kept, and it can be run again. The second
 * pass over the attempts catches one the dispatcher wrote just before this took
 * the message; after that it writes none for an erased message.
 *
 * It runs as `awcms_app`; the worker role may neither change a finished message
 * nor a consent. A message queued by a transaction that is still open is not
 * seen: erase again after it, or stop queueing first.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import type {
  EraseWhatsappRecipientInput,
  EraseWhatsappRecipientResult
} from "../../_shared/ports/whatsapp-delivery-port";
import type {
  SubjectDataEraserResult,
  SubjectDataEraserSubject
} from "../../_shared/subject-data-eraser-contract";
import { resolveWhatsappDefaultCountryCode } from "../domain/whatsapp-config";
import {
  WHATSAPP_MESSAGE_FAILED_EVENT_TYPE,
  WHATSAPP_MODULE_KEY
} from "../domain/whatsapp-events";
import {
  WHATSAPP_ATTEMPTS_LIFECYCLE_KEY,
  WHATSAPP_CONSENTS_LIFECYCLE_KEY,
  WHATSAPP_MEDIA_REQUESTS_LIFECYCLE_KEY,
  WHATSAPP_MESSAGES_LIFECYCLE_KEY,
  WHATSAPP_SERVICE_WINDOWS_LIFECYCLE_KEY,
  WHATSAPP_SUPPRESSIONS_LIFECYCLE_KEY
} from "../domain/whatsapp-lifecycle-keys";
import { OUTCOME_UNKNOWN_FAILURE_CODE } from "../domain/whatsapp-provider-contract";
import {
  ERASED_RECIPIENT,
  buildRecipientHashes,
  normalizePhoneNumber,
  parseRecipientHashKeys,
  recipientHashes
} from "../domain/whatsapp-recipient";
import { emitWhatsappMessageEvent } from "./whatsapp-event-emit";
import { readRecipientIdentifier } from "./whatsapp-recipient-identifier";

export const RECIPIENT_ERASED_FAILURE_CODE = "recipient_erased";

/** Lists travel as one comma-joined text; neither a number, a user id nor a hash has a comma. */
type Target = {
  /** Set: only this profile's messages, and those of the numbers that name no profile. */
  profileId: string | null;
  numbers: string;
  hashes: string;
  /** The hashes whose consent, suppression, reply window and sent files are this person's alone. */
  ownHashes: string;
};

type Counts = {
  messages: number;
  cancelled: number;
  outcomeUnknown: number;
  attempts: number;
  consents: number;
  suppressions: number;
  serviceWindows: number;
  mediaRequests: number;
};

type EndedRow = {
  id: string;
  status_before: string;
  status: string;
  template_key: string;
  purpose: string;
  sender_account_id: string | null;
  correlation_id: string | null;
};

/**
 * A hold on any table the erasure writes stops it, the consent and suppression
 * registers included although no purge reads them (owner decision: a legal
 * hold wins over an erasure).
 */
async function isHeld(
  tx: Bun.SQL,
  tenantId: string,
  guard: LegalHoldGuardPort
): Promise<boolean> {
  for (const key of [
    WHATSAPP_MESSAGES_LIFECYCLE_KEY,
    WHATSAPP_ATTEMPTS_LIFECYCLE_KEY,
    WHATSAPP_SERVICE_WINDOWS_LIFECYCLE_KEY,
    WHATSAPP_MEDIA_REQUESTS_LIFECYCLE_KEY,
    WHATSAPP_CONSENTS_LIFECYCLE_KEY,
    WHATSAPP_SUPPRESSIONS_LIFECYCLE_KEY
  ]) {
    if (await guard.isDescriptorHeld(tx, tenantId, key)) return true;
  }

  return false;
}

async function maskSuppressions(
  tx: Bun.SQL,
  tenantId: string,
  hashes: string
): Promise<number> {
  const rows = (await tx`
    UPDATE awcms_whatsapp_suppressions
    SET recipient_masked = ${ERASED_RECIPIENT}
    WHERE tenant_id = ${tenantId}
      AND recipient_hash = ANY(string_to_array(${hashes}, ','))
      AND recipient_masked <> ${ERASED_RECIPIENT}
    RETURNING id
  `) as unknown[];

  return rows.length;
}

async function clearAttempts(
  tx: Bun.SQL,
  tenantId: string,
  messageIds: string
): Promise<number> {
  const rows = (await tx`
    UPDATE awcms_whatsapp_delivery_attempts
    SET provider_response_snippet = NULL, error_message = NULL
    WHERE tenant_id = ${tenantId}
      AND message_id = ANY(string_to_array(${messageIds}, ',')::uuid[])
      AND (provider_response_snippet IS NOT NULL OR error_message IS NOT NULL)
    RETURNING id
  `) as unknown[];

  return rows.length;
}

async function eraseTarget(
  tx: Bun.SQL,
  tenantId: string,
  target: Target
): Promise<Counts> {
  const { profileId, numbers, hashes, ownHashes } = target;

  // `withdrawal_history` holds what an operator typed as evidence.
  const consents = (await tx`
    UPDATE awcms_whatsapp_consents
    SET recipient_masked = ${ERASED_RECIPIENT},
        recipient_hash = CASE WHEN status = 'granted'
          THEN ${ERASED_RECIPIENT} || ':' || gen_random_uuid()::text
          ELSE recipient_hash END,
        withdrawal_history = (
          SELECT coalesce(jsonb_agg(entry - 'evidenceRef'), '[]'::jsonb)
          FROM jsonb_array_elements(withdrawal_history) AS entry
        )
    WHERE tenant_id = ${tenantId}
      AND recipient_hash = ANY(string_to_array(${ownHashes}, ','))
      AND (status = 'granted' OR recipient_masked <> ${ERASED_RECIPIENT})
    RETURNING id
  `) as unknown[];

  let suppressions = await maskSuppressions(tx, tenantId, ownHashes);

  const reached = (await tx`
    SELECT id FROM awcms_whatsapp_messages
    WHERE tenant_id = ${tenantId} AND recipient <> ${ERASED_RECIPIENT}
      AND (profile_id = ${profileId}
           OR ((recipient = ANY(string_to_array(${numbers}, ','))
                OR recipient_hash = ANY(string_to_array(${hashes}, ',')))
               AND (${profileId}::uuid IS NULL OR profile_id IS NULL)))
  `) as { id: string }[];
  const ids = reached.map((row) => row.id).join(",");
  let attempts = await clearAttempts(tx, tenantId, ids);

  // One statement decides on the status it finds under the row lock, so a send
  // that ended a moment ago is not overwritten.
  const ended = (await tx`
    WITH target AS (
      SELECT id, status AS status_before,
             CASE
               WHEN status IN ('queued', 'retry_wait') THEN 'cancelled'
               WHEN status = 'sending' AND delivery_policy = 'at_most_once'
                    AND send_started_at IS NULL THEN 'cancelled'
               WHEN status = 'sending' THEN 'failed'
               ELSE status
             END AS status_after
      FROM awcms_whatsapp_messages
      WHERE tenant_id = ${tenantId}
        AND id = ANY(string_to_array(${ids}, ',')::uuid[])
      ORDER BY id
      FOR UPDATE
    )
    UPDATE awcms_whatsapp_messages AS m
    SET recipient = ${ERASED_RECIPIENT}, recipient_hash = ${ERASED_RECIPIENT},
        recipient_masked = ${ERASED_RECIPIENT}, body = ${ERASED_RECIPIENT},
        variables = '{}'::jsonb, last_error = NULL,
        -- A Meta message id is base64 text that contains the number.
        provider_message_id = NULL,
        status = target.status_after,
        failure_code = CASE
          WHEN target.status_after = target.status_before THEN m.failure_code
          WHEN target.status_after = 'cancelled'
            THEN ${RECIPIENT_ERASED_FAILURE_CODE}
          ELSE ${OUTCOME_UNKNOWN_FAILURE_CODE} END,
        next_attempt_at = CASE
          WHEN target.status_after = target.status_before THEN m.next_attempt_at
          END,
        updated_at = CASE
          WHEN target.status_after = target.status_before THEN m.updated_at
          ELSE now() END
    FROM target
    WHERE m.id = target.id
    RETURNING m.id, target.status_before, m.status, m.template_key, m.purpose,
              m.sender_account_id, m.correlation_id
  `) as EndedRow[];

  // Again, for what a send wrote while this waited for its message.
  attempts += await clearAttempts(tx, tenantId, ids);
  suppressions += await maskSuppressions(tx, tenantId, ownHashes);

  // The runtime role may not delete a window (sql/393): it is closed and
  // unlinked, and the queue purge deletes it on its next run.
  const windows = (await tx`
    UPDATE awcms_whatsapp_service_windows
    SET recipient_hash = ${ERASED_RECIPIENT} || ':' || gen_random_uuid()::text,
        last_inbound_at = now() - interval '3 days', updated_at = now()
    WHERE tenant_id = ${tenantId}
      AND recipient_hash = ANY(string_to_array(${ownHashes}, ','))
    RETURNING sender_account_id
  `) as unknown[];

  // Issue #2359. The table's guard empties the id and the hash of the file. A
  // fetch under way sees the end and hands nothing over; a module that is just
  // recording the file is waited for, one short transaction.
  const mediaRequests = (await tx`
    UPDATE awcms_whatsapp_media_requests
    SET sender_hash = ${ERASED_RECIPIENT} || ':' || gen_random_uuid()::text,
        reason = CASE WHEN status IN ('waiting', 'fetching')
          THEN 'sender_erased' ELSE reason END,
        updated_at = CASE WHEN status IN ('waiting', 'fetching')
          THEN now() ELSE updated_at END,
        status = CASE WHEN status IN ('waiting', 'fetching')
          THEN 'cancelled' ELSE status END
    WHERE tenant_id = ${tenantId}
      AND sender_hash = ANY(string_to_array(${ownHashes}, ','))
    RETURNING id
  `) as unknown[];

  const changed = ended.filter((row) => row.status !== row.status_before);
  const uncertain = changed.filter((row) => row.status === "failed");

  // A cancellation has no event of its own, here as elsewhere in the module.
  for (const row of uncertain) {
    await emitWhatsappMessageEvent(
      tx,
      tenantId,
      WHATSAPP_MESSAGE_FAILED_EVENT_TYPE,
      {
        messageId: row.id,
        templateKey: row.template_key,
        purpose: row.purpose,
        recipientMasked: ERASED_RECIPIENT,
        status: "failed",
        failureCode: OUTCOME_UNKNOWN_FAILURE_CODE,
        senderAccountId: row.sender_account_id,
        correlationId: row.correlation_id
      }
    );
  }

  return {
    messages: ended.length,
    cancelled: changed.length - uncertain.length,
    outcomeUnknown: uncertain.length,
    attempts,
    consents: consents.length,
    suppressions,
    serviceWindows: windows.length,
    mediaRequests: mediaRequests.length
  };
}

/** Everything about one number or one user id, whoever it was sent for. `WhatsappDeliveryPort.eraseRecipient`. */
export async function eraseWhatsappRecipient(
  tx: Bun.SQL,
  input: EraseWhatsappRecipientInput,
  env: NodeJS.ProcessEnv = process.env
): Promise<EraseWhatsappRecipientResult> {
  const recipient = readRecipientIdentifier(input, env);

  if (!recipient.valid) return { outcome: recipient.outcome };

  const ring = parseRecipientHashKeys(env);

  // Without the ring a consent would stay linked and nobody would be told.
  if (!ring.ok) return { outcome: "misconfigured" };

  if (await isHeld(tx, input.tenantId, input.legalHoldGuard)) {
    return { outcome: "held" };
  }

  const hashes = recipientHashes(input.tenantId, recipient, ring).all.join(",");
  const counts = await eraseTarget(tx, input.tenantId, {
    profileId: null,
    numbers: recipient.value,
    hashes,
    ownHashes: hashes
  });

  // Issue #2404: listed for a repeat after a restore, under every key of the
  // ring. In this transaction, so an erasure that cannot be listed fails.
  await tx`
    SELECT awcms_record_erased_whatsapp_recipient(${input.tenantId}::uuid, ${hashes})
  `;

  await recordAuditEvent(tx, {
    tenantId: input.tenantId,
    ...(input.actorTenantUserId
      ? { actorTenantUserId: input.actorTenantUserId }
      : {}),
    moduleKey: WHATSAPP_MODULE_KEY,
    action: "recipient_erased",
    resourceType: "whatsapp_recipient",
    severity: "critical",
    message:
      "One WhatsApp recipient was erased; a ban on writing to them was kept.",
    attributes: counts,
    correlationId: input.correlationId
  });

  return { outcome: "erased", ...counts };
}

/**
 * Repeats an erasure by number after a restore (Issue #2404), from the keyed
 * hashes the ledger holds. No number is needed: a restored row carries the hash
 * it was written with. A hold in the restored database wins.
 */
export async function replayWhatsappRecipientErasure(
  tx: Bun.SQL,
  tenantId: string,
  hashes: string,
  legalHoldGuard: LegalHoldGuardPort
): Promise<"erased" | "nothing" | "held"> {
  if (await isHeld(tx, tenantId, legalHoldGuard)) {
    const [found] = (await tx`
      SELECT EXISTS (
        SELECT 1 FROM awcms_whatsapp_messages
        WHERE tenant_id = ${tenantId} AND recipient <> ${ERASED_RECIPIENT}
          AND recipient_hash = ANY(string_to_array(${hashes}, ','))
      ) OR EXISTS (
        SELECT 1 FROM awcms_whatsapp_service_windows
        WHERE tenant_id = ${tenantId}
          AND recipient_hash = ANY(string_to_array(${hashes}, ','))
      ) OR EXISTS (
        SELECT 1 FROM awcms_whatsapp_media_requests
        WHERE tenant_id = ${tenantId}
          AND sender_hash = ANY(string_to_array(${hashes}, ','))
      ) OR EXISTS (
        SELECT 1 FROM awcms_whatsapp_consents
        WHERE tenant_id = ${tenantId}
          AND recipient_hash = ANY(string_to_array(${hashes}, ','))
          AND (status = 'granted' OR recipient_masked <> ${ERASED_RECIPIENT})
      ) OR EXISTS (
        SELECT 1 FROM awcms_whatsapp_suppressions
        WHERE tenant_id = ${tenantId}
          AND recipient_hash = ANY(string_to_array(${hashes}, ','))
          AND recipient_masked <> ${ERASED_RECIPIENT}
      ) AS any
    `) as { any: boolean }[];

    return found!.any ? "held" : "nothing";
  }

  // A message of the same number can be stored under a key that has left the
  // ring. The number on the rows the hashes match reaches it.
  const addressed = (await tx`
    SELECT DISTINCT recipient FROM awcms_whatsapp_messages
    WHERE tenant_id = ${tenantId} AND recipient <> ${ERASED_RECIPIENT}
      AND recipient_hash = ANY(string_to_array(${hashes}, ','))
  `) as { recipient: string }[];
  const counts = await eraseTarget(tx, tenantId, {
    profileId: null,
    numbers: addressed.map((row) => row.recipient).join(","),
    hashes,
    ownHashes: hashes
  });
  const touched =
    counts.messages +
    counts.attempts +
    counts.consents +
    counts.suppressions +
    counts.serviceWindows +
    counts.mediaRequests;

  return touched > 0 ? "erased" : "nothing";
}

/** Rows that only the key ring can match to a number. Without any, a missing ring misses nothing. */
async function hasHashedRows(tx: Bun.SQL, tenantId: string): Promise<boolean> {
  const [found] = (await tx`
    SELECT EXISTS (
      SELECT 1 FROM awcms_whatsapp_consents
      WHERE tenant_id = ${tenantId} AND recipient_masked <> ${ERASED_RECIPIENT}
    ) OR EXISTS (
      SELECT 1 FROM awcms_whatsapp_suppressions
      WHERE tenant_id = ${tenantId} AND recipient_masked <> ${ERASED_RECIPIENT}
    ) OR EXISTS (
      SELECT 1 FROM awcms_whatsapp_service_windows
      WHERE tenant_id = ${tenantId}
        AND NOT starts_with(recipient_hash, ${ERASED_RECIPIENT})
    ) OR EXISTS (
      SELECT 1 FROM awcms_whatsapp_media_requests
      WHERE tenant_id = ${tenantId}
        AND NOT starts_with(sender_hash, ${ERASED_RECIPIENT})
    ) AS any
  `) as { any: boolean }[];

  return found!.any;
}

/** Which rows are this person's: their profile's, their numbers', and which numbers nobody else has. */
async function resolveSubjectTarget(
  tx: Bun.SQL,
  subject: SubjectDataEraserSubject,
  env: NodeJS.ProcessEnv
): Promise<{ target: Target; notReached: string[] }> {
  const { tenantId, profileId } = subject;
  const country = resolveWhatsappDefaultCountryCode(env);
  const notReached = new Set<string>();
  const hashesOf = new Map<string, Set<string>>();

  // A deleted identifier was still their number when the messages were sent.
  const identifiers = (await tx`
    SELECT normalized_value FROM awcms_profile_identifiers
    WHERE tenant_id = ${tenantId} AND profile_id = ${profileId}
      AND identifier_type IN ('whatsapp', 'phone')
      AND normalized_value <> ${ERASED_RECIPIENT}
  `) as { normalized_value: string }[];

  for (const { normalized_value } of identifiers) {
    const phone = normalizePhoneNumber(normalized_value, country);

    if (phone.valid) hashesOf.set(phone.e164, new Set());
    else notReached.add(`${WHATSAPP_MODULE_KEY}.phone_number_unusable`);
  }

  const addressed = (await tx`
    SELECT DISTINCT recipient, recipient_hash FROM awcms_whatsapp_messages
    WHERE tenant_id = ${tenantId} AND profile_id = ${profileId}
      AND recipient <> ${ERASED_RECIPIENT}
  `) as { recipient: string; recipient_hash: string }[];

  for (const row of addressed) {
    const known = hashesOf.get(row.recipient) ?? new Set<string>();

    known.add(row.recipient_hash);
    hashesOf.set(row.recipient, known);
  }

  const ring = parseRecipientHashKeys(env);

  for (const [number, known] of hashesOf) {
    if (ring.ok) {
      for (const hash of buildRecipientHashes(tenantId, number, ring).all) {
        known.add(hash);
      }
    }
  }

  if (!ring.ok && hashesOf.size > 0 && (await hasHashedRows(tx, tenantId))) {
    notReached.add(`${WHATSAPP_MODULE_KEY}.recipient_hash_keys_unavailable`);
  }

  const numbers = [...hashesOf.keys()];
  const shared = new Set<string>();

  if (numbers.length > 0) {
    // Numbers are stored as people type them, so the last digits preselect and
    // the normalized form decides.
    const others = (await tx`
      SELECT recipient AS value FROM awcms_whatsapp_messages
      WHERE tenant_id = ${tenantId} AND profile_id <> ${profileId}
        AND recipient = ANY(string_to_array(${numbers.join(",")}, ','))
      UNION
      SELECT normalized_value FROM awcms_profile_identifiers
      WHERE tenant_id = ${tenantId} AND profile_id <> ${profileId}
        AND identifier_type IN ('whatsapp', 'phone') AND deleted_at IS NULL
        AND right(regexp_replace(normalized_value, '[^0-9]', '', 'g'), 6)
            = ANY(string_to_array(
                ${numbers.map((number) => number.slice(-6)).join(",")}, ','))
    `) as { value: string }[];

    for (const { value } of others) {
      const phone = normalizePhoneNumber(value, country);

      if (phone.valid) shared.add(phone.e164);
    }
  }

  const join = (of: string[]) =>
    of.flatMap((number) => [...(hashesOf.get(number) ?? [])]).join(",");

  return {
    target: {
      profileId,
      numbers: numbers.join(","),
      hashes: join(numbers),
      ownHashes: join(numbers.filter((number) => !shared.has(number)))
    },
    notReached: [...notReached]
  };
}

/** `SubjectDataEraser.blockedBy`: a hold matters only to a person who has something here. */
export async function whatsappErasureBlockedBy(
  tx: Bun.SQL,
  subject: SubjectDataEraserSubject,
  legalHoldGuard: LegalHoldGuardPort,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  if (!(await isHeld(tx, subject.tenantId, legalHoldGuard))) return null;

  const { target } = await resolveSubjectTarget(tx, subject, env);
  const [found] = (await tx`
    SELECT EXISTS (
      SELECT 1 FROM awcms_whatsapp_messages
      WHERE tenant_id = ${subject.tenantId} AND recipient <> ${ERASED_RECIPIENT}
        AND (profile_id = ${subject.profileId}
             OR (profile_id IS NULL
                 AND (recipient = ANY(string_to_array(${target.numbers}, ','))
                      OR recipient_hash
                         = ANY(string_to_array(${target.hashes}, ',')))))
    ) OR EXISTS (
      SELECT 1 FROM awcms_whatsapp_service_windows
      WHERE tenant_id = ${subject.tenantId}
        AND recipient_hash = ANY(string_to_array(${target.ownHashes}, ','))
    ) OR EXISTS (
      SELECT 1 FROM awcms_whatsapp_media_requests
      WHERE tenant_id = ${subject.tenantId}
        AND sender_hash = ANY(string_to_array(${target.ownHashes}, ','))
    ) OR EXISTS (
      SELECT 1 FROM awcms_whatsapp_consents
      WHERE tenant_id = ${subject.tenantId}
        AND recipient_hash = ANY(string_to_array(${target.ownHashes}, ','))
        AND (status = 'granted' OR recipient_masked <> ${ERASED_RECIPIENT})
    ) OR EXISTS (
      SELECT 1 FROM awcms_whatsapp_suppressions
      WHERE tenant_id = ${subject.tenantId}
        AND recipient_hash = ANY(string_to_array(${target.ownHashes}, ','))
        AND recipient_masked <> ${ERASED_RECIPIENT}
    ) AS any
  `) as { any: boolean }[];

  return found!.any ? `${WHATSAPP_MODULE_KEY}.legal_hold` : null;
}

/** `SubjectDataEraser.erase`. The approval route writes the audit row. */
export async function eraseWhatsappSubject(
  tx: Bun.SQL,
  subject: SubjectDataEraserSubject,
  env: NodeJS.ProcessEnv = process.env
): Promise<SubjectDataEraserResult> {
  const { target, notReached } = await resolveSubjectTarget(tx, subject, env);
  const counts = await eraseTarget(tx, subject.tenantId, target);

  return {
    rowsAffected: {
      "whatsapp_delivery.whatsapp_messages": counts.messages,
      "whatsapp_delivery.whatsapp_delivery_attempts": counts.attempts,
      "whatsapp_delivery.whatsapp_consents": counts.consents,
      "whatsapp_delivery.whatsapp_suppressions": counts.suppressions,
      "whatsapp_delivery.whatsapp_service_windows": counts.serviceWindows,
      "whatsapp_delivery.whatsapp_media_requests": counts.mediaRequests
    },
    notReached
  };
}
