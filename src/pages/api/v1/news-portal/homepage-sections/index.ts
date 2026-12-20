import { enqueueModuleContentPurge } from "../../../../../lib/edge-cache/content-purge";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { log } from "../../../../../lib/logging/logger";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  createHomepageSection,
  listHomepageSections
} from "../../../../../modules/blog-content/application/homepage-section-directory";
import { validateHomepageSectionReferences } from "../../../../../modules/blog-content/application/homepage-section-reference-validation";
import { publicContentPortAdapter } from "../../../../../modules/blog-content/application/public-content-port-adapter";
import { validateCreateHomepageSectionInput } from "../../../../../modules/blog-content/domain/homepage-section-policy";

const READ_GUARD = {
  moduleKey: "blog_content",
  activityCode: "homepage_sections",
  action: "read" as const
};

const CONFIGURE_GUARD = {
  moduleKey: "blog_content",
  activityCode: "homepage_sections",
  action: "configure" as const
};

/** `GET /api/v1/news-portal/homepage-sections` (Issue #637) — list this tenant's non-deleted homepage sections (admin view: includes disabled/out-of-schedule rows). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId }) => {
    const sections = await listHomepageSections(tx, tenantId);

    return ok({ sections });
  }
});

type CreatePrepared = {
  validation: ReturnType<typeof validateCreateHomepageSectionInput>;
};

/** `POST /api/v1/news-portal/homepage-sections` (Issue #637) — create a homepage section. `config` is validated for shape (domain layer) then for reference existence/tenant-ownership (`validateHomepageSectionReferences`) before the row is written — a request that fails either never creates a partially-written row. Not idempotent. */
export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<Record<string, unknown>>(
      request,
      "large"
    );

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateCreateHomepageSectionInput(bodyRead.value) };
  },
  authorize: CONFIGURE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Homepage section is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    const referenceValidation = await validateHomepageSectionReferences(
      tx,
      tenantId,
      input.sectionType,
      input.config,
      publicContentPortAdapter
    );

    if (!referenceValidation.valid) {
      return fail(
        422,
        "HOMEPAGE_SECTION_REFERENCE_INVALID",
        "Homepage section references invalid or inaccessible content.",
        {},
        referenceValidation.errors
      );
    }

    let section;

    try {
      section = await tx.savepoint((sp) =>
        createHomepageSection(sp, tenantId, input)
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (
        message.includes("awcms_news_portal_homepage_sections_tenant_key_dedup")
      ) {
        return fail(
          409,
          "HOMEPAGE_SECTION_KEY_CONFLICT",
          `sectionKey "${input.sectionKey}" is already in use.`
        );
      }

      throw error;
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "blog_content",
      action: "news_portal.homepage_section.created",
      resourceType: "news_portal_homepage_section",
      resourceId: section.id,
      severity: "info",
      message: `Homepage section created: ${section.sectionKey}.`,
      correlationId
    });

    log("info", "news-portal.homepage_section.created", {
      correlationId,
      tenantId,
      moduleKey: "blog_content",
      sectionId: section.id
    });

    // ADR-0042 §Rule 21 (Issue #628) — since Issue #619 `/blog/{code}` renders
    // `composeHomepage`. An editor rearranging the front page while the edge
    // serves the old arrangement is the arrangement not having happened.
    await enqueueModuleContentPurge(
      tx,
      tenantId,
      "blog_content",
      "news_portal.homepage_section.created"
    );

    return ok(section);
  }
});
