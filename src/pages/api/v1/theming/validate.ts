import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  serializeThemeTokensCss,
  validateThemeConfig
} from "../../../../modules/theming/domain/theme-config";
import { getThemeDescriptor } from "../../../../modules/theming/theme-registry";
import {
  THEMING_CONFIG_ACTIVITY_CODE,
  THEMING_MODULE_KEY
} from "../../../../modules/theming/domain/theme-permissions";

/**
 * `POST /api/v1/theming/validate` (Issue #269, ADR-0029 §4/§5) — read-only dry
 * run: validate a proposed theme config against its theme descriptor (the same
 * CSS-injection spine + declared-surface bounding the draft PUT applies) and, when
 * valid, return the exact `text/css` custom-property block it would produce —
 * writing nothing. ABAC-gated (`theming.config.read`). No idempotency (no write).
 */
const READ_GUARD = {
  moduleKey: THEMING_MODULE_KEY,
  activityCode: THEMING_CONFIG_ACTIVITY_CODE,
  action: "read" as const
};

type ValidatePrepared = { bodyValue: unknown; themeKey: string | null };

export const POST = defineTenantRoute<ValidatePrepared>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }
    const rawBody = bodyRead.value as { themeKey?: unknown } | null;

    return {
      bodyValue: bodyRead.value,
      themeKey: typeof rawBody?.themeKey === "string" ? rawBody.themeKey : null
    };
  },
  handler: async ({ prepared }) => {
    const { bodyValue, themeKey } = prepared;

    if (!themeKey) {
      return fail(400, "VALIDATION_ERROR", "A themeKey string is required.");
    }
    const descriptor = getThemeDescriptor(themeKey);
    if (!descriptor) {
      return fail(
        400,
        "UNKNOWN_THEME",
        `Theme "${themeKey}" is not a registered theme.`
      );
    }

    const validation = validateThemeConfig(descriptor, bodyValue);
    if (!validation.ok) {
      return ok({ valid: false, errors: validation.errors, previewCss: null });
    }

    // Safe by construction: only a validated config reaches the serializer, which
    // re-validates every token value before emitting it.
    const previewCss = serializeThemeTokensCss(descriptor, validation.value);
    return ok({ valid: true, errors: [], previewCss });
  }
});
