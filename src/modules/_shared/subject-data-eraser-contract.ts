/**
 * An erasure the generic one cannot do (`SubjectDataDescriptor.eraser`, Issue
 * #2341, ADR-0108 addendum of 2026-12-26).
 *
 * The generic erasure overwrites the declared columns of the rows that carry one
 * of the person's ids. That is not enough where the person is also reached by a
 * value their profile holds (a phone number), or where a row must stop its work
 * as well as lose its content (a message still waiting to be sent).
 *
 * With `anonymize`, an eraser stands beside the ordinary answer, never instead
 * of it: the generic erasure of the same table still runs afterwards, so
 * `anonymizedColumns` stays true. Every eraser runs BEFORE every generic write,
 * while the person's own values can still be read.
 *
 * With `hard_delete` on a table that reaches the person through a parent
 * (`subjectVia`), the eraser IS the deletion (Issue #2402, ADR-0142 amendment of
 * 2026-12-27). The generic erasure does not follow a join and writes nothing
 * there; the outcome is the count this eraser returns. No other answer may
 * declare one.
 */
import type { LegalHoldGuardPort } from "./ports/legal-hold-guard-port";

/** The person as one tenant knows them; every id is already resolved. */
export type SubjectDataEraserSubject = {
  tenantId: string;
  tenantUserId: string;
  identityId: string;
  profileId: string;
};

export type SubjectDataEraserResult = {
  /** Rows written, per descriptor key. Only the own key and those in `alsoWrites`. */
  rowsAffected: Readonly<Record<string, number>>;
  /**
   * What could not be reached, as FIXED codes `<moduleKey>.<reason>`. They are
   * stored in the audit trail: never a value, a hash or a mask.
   */
  notReached: readonly string[];
};

export type SubjectDataEraser = {
  /**
   * Descriptor keys of the SAME module this eraser may write besides its own.
   * They are shown to the person who approves the request, and the registry gate
   * checks that the runtime role may UPDATE each table.
   */
  alsoWrites: readonly string[];
  /**
   * Asked before the request is claimed: a fixed code when the erasure must not
   * run now (a legal hold), else `null`. It writes nothing.
   */
  blockedBy: (
    tx: Bun.TransactionSQL,
    subject: SubjectDataEraserSubject,
    legalHoldGuard: LegalHoldGuardPort
  ) => Promise<string | null>;
  /** In the approval's transaction, as the runtime role. No network call. */
  erase: (
    tx: Bun.TransactionSQL,
    subject: SubjectDataEraserSubject
  ) => Promise<SubjectDataEraserResult>;
};
