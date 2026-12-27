/**
 * The public intake, as two short database phases around the network calls
 * (ADR-0155 section 4; ADR-0006: no provider call inside a transaction).
 *
 *   phase 1  `verifyIntake`      token (tenant opened FROM the token), tenant and
 *                                module gates, source status, Origin host (https
 *                                unless a localhost dev host)
 *   (between) semantic checks, honeypot, Turnstile, THEN the per-source budget
 *                                [route]. There is deliberately NO "already
 *                                received" probe before the challenge: it would
 *                                be an eventId oracle for any token holder, so a
 *                                duplicate is decided only by the insert below
 *                                and answers exactly like a new submission.
 *   phase 2  `recordSubmission`  one transaction: insert + outbox event
 *
 * ## Every pre-proof failure is the SAME failure
 *
 * An unparseable token, an unknown tenant, an unknown source, a wrong secret, a
 * revoked or paused source, a disabled module, an unregistered Origin: all
 * `verifyIntake` returns is `null`, and it pays the same database round trips
 * and the same keyed-hash computation for each, so neither the body nor the
 * latency says which control refused. (A holder of a VALID token learns about
 * source-specific problems from `checkSourceRules`, after proof.)
 *
 * ## No person is created
 *
 * This writes a submission and one event. It creates, matches and merges no
 * person (ADR-0148 I7). The event carries an opaque reference and facts about
 * the submission, never the visitor's details.
 */
import { randomUUID } from "node:crypto";

import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  encryptField,
  keyedHashPrimary,
  matchesAnyHash
} from "../../../lib/security/field-encryption";
import {
  enforcePublicFormCaptcha,
  resolveActivePublicFormChallengeProvider
} from "../../../lib/security/public-form-challenge";
import { appendDomainEvent } from "../../domain-event-runtime/application/append-domain-event";
import { fetchTenantModuleEntry } from "../../module-management/application/tenant-module-lifecycle";
import { maskIdentifierValue } from "../../profile-identity/domain/identifier";
import {
  lookupHashCandidates,
  needsRehash,
  type WebsiteEngagementRings
} from "../domain/engagement-config";
import {
  buildSubmissionReceivedPayload,
  type SubmissionReceivedFacts
} from "../domain/engagement-events";
import {
  classifySubmissionOrigin,
  isAcceptableOriginScheme,
  isRegisteredHost,
  type SubmissionOrigin
} from "../domain/origin-policy";
import type { ParsedSourceToken } from "../domain/source-token";
import type { SubmissionRequest } from "../domain/submission-request";
import {
  SOURCE_TOKEN_HASH_PURPOSE,
  SUBMISSION_CONTACT_AAD_PURPOSE,
  SUBMISSION_CONTRACT_VERSION,
  SUBMISSION_EMAIL_HASH_PURPOSE,
  SUBMISSION_PHONE_HASH_PURPOSE,
  WEBSITE_ENGAGEMENT_MODULE_KEY,
  WEBSITE_ENGAGEMENT_SUBMISSION_AGGREGATE_TYPE,
  WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE,
  WEBSITE_ENGAGEMENT_EVENT_VERSION,
  WEBSITE_ENGAGEMENT_CHALLENGE_FORM,
  WEBSITE_ENGAGEMENT_TURNSTILE_PROVIDER_KEY,
  type ChallengeMode,
  type ChallengeOutcome,
  type ConsentMode,
  type NoticeLawfulBasis,
  type SubmissionKind
} from "../domain/website-engagement-constants";

type Sql = Bun.SQL;

/** The same SHAPE as a real stored hash, so an unknown source costs the same compare. */
const DUMMY_TOKEN_HASH = `k0:${"0".repeat(64)}`;

export type VerifiedSource = {
  tenantId: string;
  sourceId: string;
  code: string;
  acceptedKinds: SubmissionKind[];
  consentCopyVersion: string;
  consentMode: ConsentMode;
  noticeLawfulBasis: NoticeLawfulBasis | null;
  noticeLawfulBasisReference: string | null;
  challengeMode: ChallengeMode;
  origin: SubmissionOrigin;
};

type SourceRow = {
  id: string;
  code: string;
  status: string;
  token_hash: string;
  accepted_kinds: SubmissionKind[];
  consent_copy_version: string;
  consent_mode: ConsentMode;
  notice_lawful_basis: NoticeLawfulBasis | null;
  notice_lawful_basis_reference: string | null;
  challenge_mode: ChallengeMode;
};

/**
 * Phase 1. `null` is the single, uniform "refused" answer.
 *
 * The tenant is opened FROM THE TOKEN, and the secret is verified inside that
 * tenant's RLS context. A token naming a tenant that does not own the source
 * finds no row.
 */
export async function verifyIntake(
  sql: Sql,
  token: ParsedSourceToken,
  request: Request,
  rings: WebsiteEngagementRings
): Promise<VerifiedSource | null> {
  const origin = classifySubmissionOrigin(request);

  return withTenantOrThrow(sql, token.tenantId, async (tx) => {
    const tenantRows = (await tx`
      SELECT status FROM awcms_tenants WHERE id = ${token.tenantId}
    `) as { status: string }[];
    const moduleEntry = await fetchTenantModuleEntry(
      tx,
      token.tenantId,
      WEBSITE_ENGAGEMENT_MODULE_KEY
    );
    const sourceRows = (await tx`
      SELECT id, code, status, token_hash, accepted_kinds,
             consent_copy_version, consent_mode, notice_lawful_basis,
             notice_lawful_basis_reference, challenge_mode
      FROM awcms_engagement_sources
      WHERE tenant_id = ${token.tenantId}
        AND id = ${token.sourceId}
        AND deleted_at IS NULL
    `) as SourceRow[];
    const source = sourceRows[0];

    // Always computed, always compared: the work does not depend on whether the
    // source exists, nor on which key its hash was written under (the legacy
    // keys of the #1262 transition are always part of the candidate list).
    const tokenDomain = {
      purpose: SOURCE_TOKEN_HASH_PURPOSE,
      tenantId: token.tenantId
    };
    const candidates = lookupHashCandidates(token.secret, tokenDomain, rings);
    const secretMatches = matchesAnyHash(
      source?.token_hash ?? DUMMY_TOKEN_HASH,
      candidates
    );

    // Always read, for the same reason.
    const hostRows = (await tx`
      SELECT d.normalized_hostname
      FROM awcms_engagement_source_domains sd
      JOIN awcms_tenant_domains d ON d.id = sd.tenant_domain_id
      WHERE sd.tenant_id = ${token.tenantId}
        AND sd.source_id = ${token.sourceId}
        AND d.status = 'active'
        AND d.deleted_at IS NULL
    `) as { normalized_hostname: string }[];

    const accepted =
      source !== undefined &&
      secretMatches &&
      source.status === "active" &&
      tenantRows[0]?.status === "active" &&
      (moduleEntry?.tenantEnabled ?? false) &&
      origin !== null &&
      isAcceptableOriginScheme(origin) &&
      isRegisteredHost(
        origin.hostname,
        hostRows.map((row) => row.normalized_hostname)
      );

    if (!accepted || !source || !origin) return null;

    // Upgrade on use (Issue #1262, #1269 L-2): a token verified under any key
    // other than the hash ring's ACTIVE one (a legacy key of the transition, or
    // an older hash-ring key after an ordinary rotation) has its stored hash
    // re-written under the active key, so the old key can be retired.
    // Compare-and-swap on the very hash that just matched: a rotation that
    // landed meanwhile has changed it, and is never overwritten with a hash of
    // the superseded secret. Only reached AFTER every check above (token,
    // status, tenant, module, Origin), so it reveals nothing to anyone else.
    if (needsRehash(source.token_hash, rings)) {
      await tx`
        UPDATE awcms_engagement_sources
        SET token_hash = ${keyedHashPrimary(token.secret, tokenDomain, rings.hash)}
        WHERE tenant_id = ${token.tenantId}
          AND id = ${source.id}
          AND token_hash = ${source.token_hash}
          AND deleted_at IS NULL
      `;
    }

    return {
      tenantId: token.tenantId,
      sourceId: source.id,
      code: source.code,
      acceptedKinds: source.accepted_kinds,
      consentCopyVersion: source.consent_copy_version,
      consentMode: source.consent_mode,
      noticeLawfulBasis: source.notice_lawful_basis,
      noticeLawfulBasisReference: source.notice_lawful_basis_reference,
      challengeMode: source.challenge_mode,
      origin
    };
  });
}

export type SourceRuleRefusal =
  | { ok: true }
  | {
      ok: false;
      status: number;
      code: "KIND_NOT_ACCEPTED" | "CONSENT_REQUIRED" | "CONSENT_COPY_MISMATCH";
    };

/**
 * What can only be judged against the SOURCE, after proof. A refusal here is
 * specific (the website's developer needs it) and is about the request, never
 * about any person.
 */
export function checkSourceRules(
  source: Pick<
    VerifiedSource,
    "acceptedKinds" | "consentCopyVersion" | "consentMode"
  >,
  request: SubmissionRequest
): SourceRuleRefusal {
  if (!source.acceptedKinds.includes(request.kind)) {
    return { ok: false, status: 422, code: "KIND_NOT_ACCEPTED" };
  }

  if (request.kind === "interaction") return { ok: true };

  // A contact/lead is stored only with an explicit, un-implied consent to be
  // responded to. A source that shows a notice instead asks for none (Issue
  // #2379). Both name the exact text the website currently shows.
  if (
    source.consentMode !== "notice" &&
    !request.consent.purposes.includes("respond_to_inquiry")
  ) {
    return { ok: false, status: 422, code: "CONSENT_REQUIRED" };
  }

  if (request.consent.copyVersion !== source.consentCopyVersion) {
    return { ok: false, status: 409, code: "CONSENT_COPY_MISMATCH" };
  }

  return { ok: true };
}

/**
 * The challenge, outside any transaction, through the pre-session challenge
 * SEAM (`enforcePublicFormCaptcha`, Issue #1353; adopted here by Issue #1477, so
 * this intake no longer has a Turnstile path of its own). `null` means refused
 * (one generic outcome: a missing token, a rejected one, a replay, an outage, an
 * ambiguous or unreadable provider configuration and a misconfiguration are
 * indistinguishable to the caller, and the seam failing CLOSED means an outage
 * blocks forms rather than opening them).
 *
 * What stays PER SOURCE (ADR-0155): `challengeMode: none` is the source's own
 * visible opt-out and never calls the seam; and the expected hostname is the
 * VERIFIED Origin host of THIS request, handed to the seam as
 * `expectedHostname`, not one deployment-wide value, so a tenant with several
 * domains is verified against the domain the visitor was actually on. The
 * tenant is the one the source token opened.
 *
 * What the seam adds: the single-use burn, the verifier deadline, the
 * one-provider rule and the uniform refusal. Only the Turnstile provider can be
 * recorded as a stored outcome (the vocabulary is closed and CHECK-constrained);
 * any other provider that is switched on refuses rather than being recorded as
 * something it is not.
 */
export async function runChallenge(
  request: Request,
  source: Pick<VerifiedSource, "challengeMode" | "origin"> & {
    tenantId?: string;
  },
  challengeToken: string | null,
  remoteIp: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<ChallengeOutcome | null> {
  if (source.challengeMode === "none") return "source_none";

  let active: ReturnType<typeof resolveActivePublicFormChallengeProvider>;

  try {
    active = resolveActivePublicFormChallengeProvider(env);
  } catch {
    // No extension-point source installed: which provider applies is
    // unknowable, so this fails closed (the seam does the same).
    return null;
  }

  if (active.kind === "none") return "not_required";

  if (
    active.kind === "ambiguous" ||
    active.provider.key !== WEBSITE_ENGAGEMENT_TURNSTILE_PROVIDER_KEY
  ) {
    return null;
  }

  const refusal = await enforcePublicFormCaptcha(
    request,
    WEBSITE_ENGAGEMENT_CHALLENGE_FORM,
    { challengeToken: challengeToken ?? undefined },
    {
      tenantId: source.tenantId ?? null,
      clientIp: remoteIp,
      expectedHostname: source.origin.hostname,
      env
    }
  );

  return refusal === null ? "turnstile_verified" : null;
}

export type RecordResult =
  | { outcome: "created"; submissionId: string }
  | { outcome: "duplicate" }
  | { outcome: "source_gone" };

/**
 * Phase 2: one transaction. The source row is re-read FOR SHARE so a revocation
 * that landed between the phases wins; the replay key's unique index is the
 * duplicate decision (`ON CONFLICT DO NOTHING`), not a read-then-write two
 * concurrent submissions could interleave with.
 */
export async function recordSubmission(
  sql: Sql,
  source: VerifiedSource,
  request: SubmissionRequest,
  challenge: ChallengeOutcome,
  rings: WebsiteEngagementRings,
  correlationId: string | undefined,
  now: Date = new Date()
): Promise<RecordResult> {
  return withTenantOrThrow(sql, source.tenantId, async (tx) => {
    const live = (await tx`
      SELECT 1 AS present
      FROM awcms_engagement_sources
      WHERE tenant_id = ${source.tenantId}
        AND id = ${source.sourceId}
        AND status = 'active'
        AND deleted_at IS NULL
      FOR SHARE
    `) as { present: number }[];

    if (live.length === 0) return { outcome: "source_gone" } as const;

    const submissionId = randomUUID();
    const occurredAt = request.occurredAt ?? now;
    const isInteraction = request.kind === "interaction";
    const contact = request.contact;

    const encrypted =
      !isInteraction && contact
        ? encryptField(
            JSON.stringify({
              name: contact.name,
              email: contact.email,
              phone: contact.phone,
              company: contact.company,
              subject: contact.subject,
              message: contact.message
            }),
            {
              purpose: SUBMISSION_CONTACT_AAD_PURPOSE,
              tenantId: source.tenantId,
              rowId: submissionId
            },
            rings.encryption
          )
        : null;
    const emailHash =
      !isInteraction && contact?.emailNormalized
        ? keyedHashPrimary(
            contact.emailNormalized,
            {
              purpose: SUBMISSION_EMAIL_HASH_PURPOSE,
              tenantId: source.tenantId
            },
            rings.hash
          )
        : null;
    const phoneHash =
      !isInteraction && contact?.phoneNormalized
        ? keyedHashPrimary(
            contact.phoneNormalized,
            {
              purpose: SUBMISSION_PHONE_HASH_PURPOSE,
              tenantId: source.tenantId
            },
            rings.hash
          )
        : null;
    const emailMasked =
      !isInteraction && contact?.emailNormalized
        ? maskIdentifierValue(contact.emailNormalized, "email")
        : null;
    const phoneMasked =
      !isInteraction && contact?.phoneNormalized
        ? maskIdentifierValue(contact.phoneNormalized, "phone")
        : null;
    const consentMode = isInteraction ? null : source.consentMode;
    // On a notice nobody asked for the consent to be answered, so it is not
    // stored even when an older form still sends it (Issue #2379).
    const purposes = isInteraction
      ? []
      : consentMode === "notice"
        ? request.consent.purposes.filter(
            (purpose) => purpose !== "respond_to_inquiry"
          )
        : request.consent.purposes;
    const consentAt = purposes.length > 0 ? now : null;
    const a = request.attribution;

    const inserted = (await tx`
      INSERT INTO awcms_engagement_submissions
        (id, tenant_id, source_id, event_id, kind, interaction_type, topic, locale,
         privacy_class, occurred_at, received_at,
         contact_encrypted, email_hash, phone_hash, email_masked, phone_masked,
         consent_mode, notice_lawful_basis, notice_lawful_basis_reference,
         consent_purposes, consent_copy_version, consent_page_path,
         consent_at,
         landing_path, referrer_host, utm_source, utm_medium, utm_campaign,
         utm_term, utm_content,
         origin_host, origin_via, challenge_outcome, contract_version)
      VALUES
        (${submissionId}, ${source.tenantId}, ${source.sourceId}, ${request.eventId},
         ${request.kind}, ${request.interactionType}, ${request.topic}, ${request.locale},
         ${isInteraction ? "anonymous" : "personal"}, ${occurredAt}, ${now},
         ${encrypted}, ${emailHash}, ${phoneHash}, ${emailMasked}, ${phoneMasked},
         ${consentMode}, ${isInteraction ? null : source.noticeLawfulBasis},
         ${isInteraction ? null : source.noticeLawfulBasisReference},
         ${tx.array(purposes, "text")},
         ${isInteraction ? null : request.consent.copyVersion},
         ${isInteraction ? null : request.consent.pagePath}, ${consentAt},
         ${a.landingPath}, ${a.referrerHost}, ${a.utmSource}, ${a.utmMedium},
         ${a.utmCampaign}, ${a.utmTerm}, ${a.utmContent},
         ${source.origin.hostname}, ${source.origin.via}, ${challenge},
         ${SUBMISSION_CONTRACT_VERSION})
      ON CONFLICT (tenant_id, source_id, event_id) DO NOTHING
      RETURNING id
    `) as { id: string }[];

    if (inserted.length === 0) return { outcome: "duplicate" } as const;

    const identifiers: ("email" | "phone")[] = [];
    if (emailHash) identifiers.push("email");
    if (phoneHash) identifiers.push("phone");

    const facts: SubmissionReceivedFacts = {
      submissionId,
      sourceId: source.sourceId,
      sourceCode: source.code,
      clientEventId: request.eventId,
      kind: request.kind,
      interactionType: request.interactionType,
      topic: request.topic,
      locale: request.locale,
      occurredAt,
      receivedAt: now,
      originHost: source.origin.hostname,
      originVia: source.origin.via,
      challenge,
      consent: {
        mode: consentMode,
        purposes,
        copyVersion: isInteraction ? null : request.consent.copyVersion,
        pagePath: isInteraction ? null : request.consent.pagePath,
        consentAt
      },
      attribution: a,
      identifiers,
      privacyClass: isInteraction ? "anonymous" : "personal"
    };

    await appendDomainEvent(tx, source.tenantId, {
      eventType: WEBSITE_ENGAGEMENT_SUBMISSION_RECEIVED_EVENT_TYPE,
      eventVersion: WEBSITE_ENGAGEMENT_EVENT_VERSION,
      aggregateType: WEBSITE_ENGAGEMENT_SUBMISSION_AGGREGATE_TYPE,
      aggregateId: submissionId,
      producerModule: WEBSITE_ENGAGEMENT_MODULE_KEY,
      correlationId: correlationId ?? null,
      payload: buildSubmissionReceivedPayload(facts),
      occurredAt: now
    });

    return { outcome: "created", submissionId } as const;
  });
}
