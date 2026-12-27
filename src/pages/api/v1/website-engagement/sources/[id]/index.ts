import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  deleteSource,
  fetchSource,
  updateSource
} from "../../../../../../modules/website-engagement/application/source-directory";
import {
  asUuid,
  auditWebsiteEngagement,
  badId,
  noticeBasisRefused,
  notFound,
  personOnlyRefusal,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent,
  withEffectiveChallenge
} from "../../../../../../modules/website-engagement/application/route-support";
import {
  validateUpdateSource,
  type UpdateSourceInput
} from "../../../../../../modules/website-engagement/domain/source-validation";
import { WEBSITE_ENGAGEMENT_GUARDS } from "../../../../../../modules/website-engagement/domain/website-engagement-constants";

/** `GET /api/v1/website-engagement/sources/{id}` — one source. An id in another tenant answers exactly like an id that does not exist. */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: WEBSITE_ENGAGEMENT_GUARDS.readSources,
  handler: async (context) => {
    const id = asUuid(context.params.id);

    if (!id) return badId();

    const source = await fetchSource(context.tx, context.tenantId, id);

    return source ? ok(withEffectiveChallenge(source)) : notFound("Source");
  }
});

type PatchPrepared = {
  input: UpdateSourceInput;
  idempotencyKey: string | null;
};

const PATCH_SCOPE = "website_engagement_source_downgrade_challenge";

/**
 * `PATCH /api/v1/website-engagement/sources/{id}` — rename, pause or resume,
 * change the consent copy version, the challenge mode, the accepted kinds or
 * the host list. Revocation is its own endpoint and a revoked source cannot be
 * changed (`409 SOURCE_REVOKED`).
 *
 * Setting `challengeMode: "none"` (switching the third-party challenge OFF for a
 * source, audit L6) REQUIRES an `Idempotency-Key` (`400 IDEMPOTENCY_REQUIRED`
 * without it), and any change of the mode writes a warning audit row naming the
 * old and the new mode. No secret is involved. A change of `consentMode` (Issue
 * #2379) is audited the same way and needs no key. It needs a new
 * `consentCopyVersion`, and so does another lawful basis (`422
 * CONSENT_COPY_VERSION_UNCHANGED`). `notice` needs a stated lawful basis (`422
 * NOTICE_LAWFUL_BASIS_REQUIRED`).
 */
export const PATCH = defineTenantRoute<PatchPrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const input = await readValidatedBody(request, validateUpdateSource);

    if (input instanceof Response) return input;

    if (input.challengeMode !== "none") {
      return { input, idempotencyKey: null };
    }

    const idempotencyKey = readIdempotencyKey(request);

    return idempotencyKey instanceof Response
      ? idempotencyKey
      : { input, idempotencyKey };
  },
  authorize: WEBSITE_ENGAGEMENT_GUARDS.manageSources,
  handler: async (context) => {
    const refused = personOnlyRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    const apply = async (): Promise<
      { status: number; body: Record<string, unknown> } | Response
    > => {
      const result = await updateSource(
        tx,
        tenantId,
        actor,
        id,
        prepared.input
      );

      if (result.outcome === "not_found") return notFound("Source");

      if (result.outcome === "revoked") {
        return fail(
          409,
          "SOURCE_REVOKED",
          "A revoked source cannot be changed."
        );
      }

      if (result.outcome === "domain_not_found") {
        return fail(
          422,
          "DOMAIN_NOT_FOUND",
          "A listed domain is not a live domain of this tenant."
        );
      }

      if (result.outcome === "copy_version_unchanged") {
        return fail(
          422,
          "CONSENT_COPY_VERSION_UNCHANGED",
          "Changing consentMode or noticeLawfulBasis requires a new consentCopyVersion.",
          {},
          [
            {
              field: "consentCopyVersion",
              message:
                "Give a new version when consentMode or noticeLawfulBasis changes."
            }
          ]
        );
      }

      if (result.outcome === "notice_basis_refused") {
        return noticeBasisRefused(result);
      }

      const { source, previous } = result;

      await auditWebsiteEngagement(context, {
        action: "website_engagement.source.update",
        resourceType: "website_engagement_source",
        resourceId: id,
        severity: "warning",
        message: "Website source changed.",
        attributes: {
          // Which fields changed, never their values. The exceptions are the
          // two modes, which are fixed codes, and the stated lawful basis with
          // its reference, which the controller must be able to account for.
          fields: Object.keys(prepared.input).sort(),
          ...(prepared.input.challengeMode !== undefined
            ? {
                challengeModeFrom: previous.challengeMode,
                challengeModeTo: prepared.input.challengeMode
              }
            : {}),
          ...(prepared.input.consentMode !== undefined
            ? {
                consentModeFrom: previous.consentMode,
                consentModeTo: prepared.input.consentMode
              }
            : {}),
          ...(previous.noticeLawfulBasis !== source.noticeLawfulBasis ||
          previous.noticeLawfulBasisReference !==
            source.noticeLawfulBasisReference
            ? {
                noticeLawfulBasisFrom: previous.noticeLawfulBasis,
                noticeLawfulBasisTo: source.noticeLawfulBasis,
                noticeLawfulBasisReferenceFrom:
                  previous.noticeLawfulBasisReference,
                noticeLawfulBasisReferenceTo: source.noticeLawfulBasisReference
              }
            : {})
        }
      });

      return {
        status: 200,
        body: { ...withEffectiveChallenge(source) }
      };
    };

    if (prepared.idempotencyKey === null) {
      const outcome = await apply();

      return outcome instanceof Response ? outcome : ok(outcome.body);
    }

    return runIdempotent(
      tx,
      tenantId,
      PATCH_SCOPE,
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      apply
    );
  }
});

/** `DELETE /api/v1/website-engagement/sources/{id}` — soft delete. The source stops accepting at once; its submissions stay until retention removes them. */
export const DELETE = defineTenantRoute({
  workClass: "interactive",
  authorize: WEBSITE_ENGAGEMENT_GUARDS.manageSources,
  handler: async (context) => {
    const refused = personOnlyRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const result = await deleteSource(
      context.tx,
      context.tenantId,
      context.auth.context.tenantUserId,
      id
    );

    if (result.outcome === "not_found") return notFound("Source");

    await auditWebsiteEngagement(context, {
      action: "website_engagement.source.delete",
      resourceType: "website_engagement_source",
      resourceId: id,
      severity: "warning",
      message: "Website source deleted."
    });

    return ok({ id, deleted: true });
  }
});
