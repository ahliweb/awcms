import { textFieldProblem } from "../../../../../../modules/_shared/body-fields";
import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { fetchActiveEmailTemplate } from "../../../../../../modules/email/application/email-template-directory";
import { buildSyntheticSampleVariables } from "../../../../../../modules/email/domain/email-template-preview";
import { toMailLocale } from "../../../../../../modules/email/application/tenant-mail-locale";
import {
  renderEmailTemplate,
  resolveTemplateLocale
} from "../../../../../../modules/email/domain/email-template-render";

const READ_GUARD = {
  moduleKey: "email",
  activityCode: "template",
  action: "read" as const
};

type PreviewBody = {
  locale?: unknown;
  variables?: unknown;
};

type PreviewPrepared = { body: PreviewBody | null | undefined };

/**
 * `POST /api/v1/email/templates/{id}/preview` — renders a template for
 * admin preview. Never touches `awcms_email_messages`/the queue and
 * never accepts a real recipient address. Default variables are synthetic
 * sample data (`buildSyntheticSampleVariables`); an optional
 * `{ locale?, variables? }` body can override the locale and/or supply
 * sample values — `variables` still passes through the same category
 * allowlist as a real send, so a caller cannot inject an arbitrary
 * unlisted token even in preview.
 *
 * ADR-0193 step 4: default `write` class (a POST that reads and renders). The
 * `read` action is admitted for a machine credential on both paths, so nothing
 * changes for one.
 */
export const POST = defineTenantRoute<PreviewPrepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<PreviewBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { body: bodyRead.value };
  },
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, prepared, params }) => {
    const templateId = params.id;
    const body = prepared.body;

    if (!templateId) {
      return fail(400, "VALIDATION_ERROR", "Template id is required.");
    }

    const problem = textFieldProblem(body, ["locale"]);

    if (problem) return fail(400, "VALIDATION_ERROR", problem);

    if (
      body?.variables !== undefined &&
      (typeof body.variables !== "object" ||
        body.variables === null ||
        Array.isArray(body.variables))
    ) {
      return fail(400, "VALIDATION_ERROR", "variables must be an object.");
    }

    const requestedLocale =
      typeof body?.locale === "string" && body.locale.trim().length > 0
        ? body.locale.trim()
        : "en";

    const overrideVariables = (body?.variables ?? {}) as Record<
      string,
      unknown
    >;

    const template = await fetchActiveEmailTemplate(tx, tenantId, templateId);

    if (!template) {
      return fail(404, "RESOURCE_NOT_FOUND", "Email template not found.");
    }

    const sampleVariables = {
      ...buildSyntheticSampleVariables(template.templateKey),
      ...Object.fromEntries(
        Object.entries(overrideVariables).map(([key, value]) => [
          key,
          String(value)
        ])
      )
    };

    // The language a mail from this template would have, not only the one asked for.
    const locale = resolveTemplateLocale(
      template,
      toMailLocale(requestedLocale)
    );
    const rendered = renderEmailTemplate(
      {
        subjectTemplate: template.subjectTemplate,
        textBodyTemplate: template.textBodyTemplate,
        htmlBodyTemplate: template.htmlBodyTemplate
      },
      sampleVariables,
      template.templateKey,
      locale
    );

    return ok({ locale, ...rendered });
  }
});
