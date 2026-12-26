/**
 * What the contact reveal reads and counts (Issue #2336, ADR-0153 addendum of
 * 26 December 2026): the attempts of one person, and the one row a reveal may
 * decrypt. The order of the steps is the route's; nothing here decrypts.
 *
 * ## Why the limit is counted in PostgreSQL
 *
 * The shared limiter (`src/lib/security/rate-limit`) falls back to a counter per
 * process when Redis is away. For a limit that protects contact values that is a
 * silent way around it, so the count is a row the caller's own transaction
 * writes: it cannot be lost, and a rolled-back reveal gives its attempt back.
 *
 * ## Why it is one statement
 *
 * Reading the count first and adding the attempt second lets two requests of one
 * person both see 29. `INSERT ... ON CONFLICT DO UPDATE ... WHERE` locks the
 * person's row, counts and adds in one step, and answers no row when the hour is
 * full. The requests of one person therefore run one after the other, which is
 * the point.
 */
import type { ContactPointKind } from "../domain/crm-leads-constants";

/**
 * Attempts per person (per tenant user) in the window. A constant, not a
 * setting: the owner decided it on 26 December 2026, and `sql/1021` holds the
 * same number.
 */
export const REVEAL_LIMIT = 30;
export const REVEAL_WINDOW_SECONDS = 3600;

type Sql = Bun.SQL;

export type RevealSlot =
  | { outcome: "taken" }
  | {
      outcome: "refused";
      retryAfterSec: number;
      /** `true` for the first refusal of this person in an hour: the caller writes the audit row. */
      audit: boolean;
    };

/** Counts one attempt, or refuses it. Call it once per request. */
export async function takeRevealSlot(
  tx: Sql,
  tenantId: string,
  tenantUserId: string
): Promise<RevealSlot> {
  const taken = (await tx`
    INSERT INTO awcms_crm_lead_contact_reveal_budgets AS b
      (tenant_id, tenant_user_id, attempted_at)
    VALUES (${tenantId}, ${tenantUserId}, ARRAY[clock_timestamp()])
    ON CONFLICT (tenant_id, tenant_user_id) DO UPDATE
      SET attempted_at = ARRAY(
            SELECT a.at FROM unnest(b.attempted_at) AS a(at)
            WHERE a.at > clock_timestamp()
                         - make_interval(secs => ${REVEAL_WINDOW_SECONDS})
            ORDER BY a.at
          ) || clock_timestamp()
      WHERE (
        SELECT count(*) FROM unnest(b.attempted_at) AS a(at)
        WHERE a.at > clock_timestamp()
                     - make_interval(secs => ${REVEAL_WINDOW_SECONDS})
      ) < ${REVEAL_LIMIT}
    RETURNING 1
  `) as unknown[];

  if (taken.length > 0) return { outcome: "taken" };

  // The refused statement above still holds the row's lock, so the two reads
  // below see the row no other request of this person can change.
  const audited = (await tx`
    UPDATE awcms_crm_lead_contact_reveal_budgets
    SET refusal_audited_at = clock_timestamp()
    WHERE tenant_id = ${tenantId} AND tenant_user_id = ${tenantUserId}
      AND (
        refusal_audited_at IS NULL
        OR refusal_audited_at <= clock_timestamp()
                                 - make_interval(secs => ${REVEAL_WINDOW_SECONDS})
      )
    RETURNING 1
  `) as unknown[];
  const oldest = (await tx`
    SELECT ceil(extract(epoch FROM
             min(a.at) + make_interval(secs => ${REVEAL_WINDOW_SECONDS})
             - clock_timestamp()))::int AS seconds
    FROM awcms_crm_lead_contact_reveal_budgets b,
         unnest(b.attempted_at) AS a(at)
    WHERE b.tenant_id = ${tenantId} AND b.tenant_user_id = ${tenantUserId}
      AND a.at > clock_timestamp()
                 - make_interval(secs => ${REVEAL_WINDOW_SECONDS})
  `) as { seconds: number | null }[];

  return {
    outcome: "refused",
    retryAfterSec: Math.max(1, oldest[0]?.seconds ?? 1),
    audit: audited.length > 0
  };
}

export type RevealableContact = {
  id: string;
  kind: ContactPointKind;
  platform: string | null;
  valueEncrypted: string;
};

/**
 * The live contact point of THIS lead, or `null`. One statement whatever the
 * reason of a miss: unknown, another tenant's, another lead's, revoked, erased,
 * or a lead that is deleted or anonymised. A merged lead is answered (its
 * contact points stay on it and are not copied to the survivor), and so is a
 * converted one.
 */
export async function readRevealableContact(
  tx: Sql,
  tenantId: string,
  leadId: string,
  contactPointId: string
): Promise<RevealableContact | null> {
  const rows = (await tx`
    SELECT c.id, c.kind, c.platform, c.value_encrypted
    FROM awcms_crm_lead_contact_points c
    JOIN awcms_crm_leads l ON l.tenant_id = c.tenant_id AND l.id = c.lead_id
    WHERE c.tenant_id = ${tenantId}
      AND c.id = ${contactPointId}
      AND c.lead_id = ${leadId}
      AND c.revoked_at IS NULL
      AND c.erased_at IS NULL
      AND l.deleted_at IS NULL
      AND l.status <> 'anonymized'
  `) as {
    id: string;
    kind: ContactPointKind;
    platform: string | null;
    value_encrypted: string;
  }[];
  const row = rows[0];

  return row
    ? {
        id: row.id,
        kind: row.kind,
        platform: row.platform,
        valueEncrypted: row.value_encrypted
      }
    : null;
}
