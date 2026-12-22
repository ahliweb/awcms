import { findInvisibleCharacter } from "../../_shared/invisible-characters";
import { isValidSlug } from "./slug-policy";

export type ValidationError = {
  field: string;
  message: string;
};

/**
 * Core fields shared by posts and pages (doc issue #537 §Core Data Rules).
 * Lifecycle fields (`status`, `visibility`), SEO fields, and page-only
 * fields (`pageType`, `parentPageId`, `menuOrder`) are validated separately
 * (`post-status.ts`, `seo-validation.ts`) so each concern stays independently
 * testable — Issue #538/#539's create/update handlers compose all of them.
 */
export type BlogContentCoreInput = {
  title: string;
  slug: string;
  excerpt: string | null;
  /**
   * ADR-0100 — the non-body ENVELOPE. The body lives in `bodyPortableText`;
   * this carries whatever else a consumer stores here (notably `awcmsAstro`),
   * and its `blocks` key is overwritten with the derived projection on write.
   */
  contentJson: Record<string, unknown>;
  locale: string;
};

export type BlogContentCoreValidationResult =
  | { valid: true; value: BlogContentCoreInput }
  | { valid: false; errors: ValidationError[] };

/**
 * Exported so a form can render `maxlength` from the SAME constant this
 * validator enforces. A hand-typed bound in markup drifts into a browser that
 * accepts what the server rejects with a 400 the author cannot act on — the
 * reason `/admin/data-lifecycle` exported its own bounds, and the reason
 * `reporting`, `workflow-approval` and `domain-event-runtime` each grew a
 * bounds module rather than a second copy of a number.
 */
export const MAX_TITLE_LENGTH = 200;
export const MAX_EXCERPT_LENGTH = 500;

/** Same list `email-template-validation.ts` uses for admin-authored HTML template shells (doc 20 §XSS) — applied here to `contentJson`/`contentText` (Issue #538 acceptance criterion: "Unsafe HTML/script/embed content is rejected or sanitized"). Rejects rather than sanitizes, same choice email templates made. */
const UNSAFE_HTML_PATTERNS: readonly RegExp[] = [
  /<script\b/i,
  /<iframe\b/i,
  /<embed\b/i,
  /<object\b/i,
  /\bon\w+\s*=/i,
  /javascript:/i
];

/** Exported for reuse by other free-text fields in this module (Issue #542's widget `bodyText`) that need the same reject-don't-sanitize check, without duplicating the pattern list. */
export function containsUnsafeHtml(value: string): boolean {
  return UNSAFE_HTML_PATTERNS.some((pattern) => pattern.test(value));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Field-level validators, each independently usable so a partial-update
 * validator (Issue #538's `PATCH /api/v1/blog/posts/{id}`) can check only
 * the fields actually present in the request body, without needing to
 * fabricate placeholder values for the fields it composes from
 * `validateBlogContentCore`.
 */
export function validateTitleField(value: unknown): ValidationError | null {
  if (!isNonEmptyString(value)) {
    return { field: "title", message: "title is required." };
  }

  if (value.length > MAX_TITLE_LENGTH) {
    return {
      field: "title",
      message: `title must be at most ${MAX_TITLE_LENGTH} characters.`
    };
  }

  return null;
}

export function validateSlugField(value: unknown): ValidationError | null {
  if (!isNonEmptyString(value)) {
    return { field: "slug", message: "slug is required." };
  }

  if (!isValidSlug(value)) {
    return {
      field: "slug",
      message:
        "slug must be lowercase alphanumeric segments separated by single hyphens."
    };
  }

  return null;
}

export function validateExcerptField(value: unknown): ValidationError | null {
  if (
    value !== undefined &&
    value !== null &&
    (typeof value !== "string" || value.length > MAX_EXCERPT_LENGTH)
  ) {
    return {
      field: "excerpt",
      message: `excerpt must be a string of at most ${MAX_EXCERPT_LENGTH} characters.`
    };
  }

  return null;
}

/**
 * Section 3.6 on the text of legacy `contentJson.blocks` (paragraph, heading
 * and quote `text`, list `items`), multi-line. PATCH and POST may send only
 * `contentJson` (the projection of the body), and that path never reaches the
 * Portable Text validator, so without this a body written there skipped the
 * rule. Other block fields are not inspected.
 */
function findInvisibleInContentBlocks(
  value: Record<string, unknown>
): ValidationError | null {
  const blocks = value.blocks;

  if (!Array.isArray(blocks)) {
    return null;
  }

  for (const [index, block] of blocks.entries()) {
    if (typeof block !== "object" || block === null) {
      continue;
    }

    const record = block as Record<string, unknown>;
    const texts: [string, unknown][] = [["text", record.text]];

    if (Array.isArray(record.items)) {
      for (const [itemIndex, item] of record.items.entries()) {
        texts.push([`items[${itemIndex}]`, item]);
      }
    }

    for (const [name, text] of texts) {
      if (typeof text !== "string") {
        continue;
      }

      const finding = findInvisibleCharacter(text, { multiline: true });

      if (finding) {
        return {
          field: `contentJson.blocks[${index}].${name}`,
          message: `Block ${index + 1}: Error ${finding.code}: control or invisible character at position ${finding.position}; remove it.`
        };
      }
    }
  }

  return null;
}

export function validateContentJsonField(
  value: unknown
): ValidationError | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      field: "contentJson",
      message: "contentJson is required and must be an object."
    };
  }

  const invisible = findInvisibleInContentBlocks(
    value as Record<string, unknown>
  );

  if (invisible) {
    return invisible;
  }

  if (containsUnsafeHtml(JSON.stringify(value))) {
    return {
      field: "contentJson",
      message:
        "contentJson must not contain <script>, <iframe>, <embed>, <object>, inline event handler attributes, or javascript: URLs."
    };
  }

  return null;
}

export function validateContentTextField(
  value: unknown
): ValidationError | null {
  if (!isNonEmptyString(value)) {
    return { field: "contentText", message: "contentText is required." };
  }

  if (containsUnsafeHtml(value)) {
    return {
      field: "contentText",
      message:
        "contentText must not contain <script>, <iframe>, <embed>, <object>, inline event handler attributes, or javascript: URLs."
    };
  }

  return null;
}

export function validateLocaleField(value: unknown): ValidationError | null {
  if (value !== undefined && !isNonEmptyString(value)) {
    return {
      field: "locale",
      message: "locale must be a non-empty string when provided."
    };
  }

  return null;
}

export type DeleteReasonInput = {
  reason: string;
};

export type DeleteReasonValidationResult =
  | { valid: true; value: DeleteReasonInput }
  | { valid: false; errors: ValidationError[] };

/**
 * Shared soft-delete `{ reason: string }` body validator (Issue #538's
 * `DELETE /api/v1/blog/posts/{id}` established this shape; Issue #539
 * reuses it verbatim for pages and terms rather than re-deriving it).
 */
export function validateDeleteReasonInput(
  body: unknown
): DeleteReasonValidationResult {
  const record = (body ?? {}) as Record<string, unknown>;

  if (!isNonEmptyString(record.reason)) {
    return {
      valid: false,
      errors: [{ field: "reason", message: "reason is required." }]
    };
  }

  return { valid: true, value: { reason: record.reason.trim() } };
}

/**
 * ADR-0100 — `contentText` is DERIVED and must not be supplied.
 *
 * Refused loudly rather than ignored. A field that is silently dropped is one a
 * caller keeps sending for months while believing it does something, and the
 * belief only surfaces when their search results disagree with their articles.
 * The message names the replacement so the fix is obvious from the response.
 */
export function rejectSuppliedContentText(
  value: unknown
): ValidationError | null {
  if (value === undefined) {
    return null;
  }

  return {
    field: "contentText",
    message:
      "contentText is derived from bodyPortableText and must not be supplied (ADR-0100). Remove it from the request."
  };
}

export function validateBlogContentCore(
  body: unknown
): BlogContentCoreValidationResult {
  const record = (body ?? {}) as Record<string, unknown>;
  const errors = [
    validateTitleField(record.title),
    validateSlugField(record.slug),
    validateExcerptField(record.excerpt),
    // ADR-0100 — `contentJson` is now the non-body ENVELOPE and is optional. It
    // still carries `awcmsAstro`, the structured sidecar the sibling repo
    // stores there, so a caller may send it; its `blocks` key is overwritten
    // with the derived projection either way.
    record.contentJson === undefined
      ? null
      : validateContentJsonField(record.contentJson),
    rejectSuppliedContentText(record.contentText),
    validateLocaleField(record.locale)
  ].filter((error): error is ValidationError => error !== null);

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      title: (record.title as string).trim(),
      slug: (record.slug as string).trim(),
      excerpt:
        record.excerpt === undefined || record.excerpt === null
          ? null
          : (record.excerpt as string).trim(),
      contentJson: (record.contentJson ?? {}) as Record<string, unknown>,
      locale: isNonEmptyString(record.locale) ? record.locale.trim() : "id"
    }
  };
}
