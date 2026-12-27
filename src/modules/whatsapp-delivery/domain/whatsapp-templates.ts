import { requireExtensionPointModules } from "../../_shared/extension-point-source";
import type { ModuleDescriptor } from "../../_shared/module-contract";
import { WHATSAPP_CAPTION_MAX_LENGTH } from "./whatsapp-attachment";

/**
 * Template registry for `whatsapp_delivery` (Issue #963, ADR-0133 sections 2
 * and 4). A template key is registered with exactly ONE purpose and a versioned
 * variable allow-list; a caller cannot send a `marketing` template as
 * `transactional`, and a variable that is not on the list is DROPPED by the
 * renderer — payroll safety is enforced here, not by caller discipline.
 *
 * The registry is code, not rows: consuming modules call
 * `registerWhatsappTemplate` from their own module scope with a module-prefixed
 * key (`booking.reminder`, `commerce.order_paid`). Upstream ships no business
 * wording except the neutral `system.notice`.
 *
 * Since ADR-0164 (Issue #1277) a module DECLARES its templates in its
 * descriptor (`ModuleDescriptor.whatsappTemplates`) and this registry loads
 * them on first lookup, in whatever process asks. A process that never imported
 * the owning module (`whatsapp:dispatch`) used to fail the message terminally
 * as `template_unknown`; `registerWhatsappTemplate` is now the loader's tool,
 * and `bun run extension-points:check` rejects any other caller outside tests.
 */
export type WhatsappPurpose = "transactional" | "security" | "marketing";

export const WHATSAPP_PURPOSES: readonly WhatsappPurpose[] = [
  "transactional",
  "security",
  "marketing"
];

/**
 * What happens when a send MAY have reached the provider and nobody knows
 * (Issue #2324, ADR-0133 section 5.5).
 *
 * - `at_least_once` (default): it is repeated. The person may get it twice.
 * - `at_most_once`: it is never repeated. The row ends `failed` with
 *   `outcome_unknown`, and a status webhook can still settle it as `sent`.
 */
export type WhatsappDeliveryPolicy = "at_most_once" | "at_least_once";

export const WHATSAPP_DELIVERY_POLICIES: readonly WhatsappDeliveryPolicy[] = [
  "at_most_once",
  "at_least_once"
];

export type WhatsappTemplateDefinition = {
  /** `<module>.<name>`, lower-case snake segments. */
  key: string;
  /** Bumped when wording or variables change; stored on the queue row. */
  version: number;
  purpose: WhatsappPurpose;
  /** Body with `{{variable}}` placeholders. Only allow-listed names are substituted. */
  body: string;
  /** The variable allow-list, in the order a provider template expects them. */
  variables: readonly string[];
  /** Variables that are secrets (an OTP code). The row is cleared at a terminal state. */
  secretVariables?: readonly string[];
  /**
   * Meta pre-approved template identity; an operator may set another one per
   * WABA (Issue #2254). Without either, a provider that requires
   * one fails the message terminally — it never falls back to free text for
   * `transactional`/`marketing` (ADR-0133 section 10, Q4). A `security` template
   * with one has exactly one secret variable, the code (Issue #2254).
   */
  providerTemplate?: { name: string; language: string };
  /** Omitted: `at_least_once`. Copied to the row at enqueue. */
  deliveryPolicy?: WhatsappDeliveryPolicy;
  /**
   * Variables that keep their line breaks and may be as long as the body
   * (a reply a person typed). Not together with `providerTemplate`: a template
   * parameter is a single line.
   */
  multilineVariables?: readonly string[];
  /** Empties body and variables when the message ends, as for a secret. Copied to the row at enqueue. */
  clearContentAtEnd?: boolean;
  /** Every message of this template carries one file, and `body` is the text under it (Issue #2342). */
  attachment?: "required";
};

const KEY_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const VARIABLE_PATTERN = /^[a-z][a-zA-Z0-9_]*$/;
const MAX_VARIABLE_LENGTH = 1000;
const MAX_BODY_LENGTH = 4096;

const registry = new Map<string, WhatsappTemplateDefinition>();

export class WhatsappTemplateRegistrationError extends Error {}

function sameDefinition(
  a: WhatsappTemplateDefinition,
  b: WhatsappTemplateDefinition
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function registerWhatsappTemplate(
  definition: WhatsappTemplateDefinition
): void {
  if (!KEY_PATTERN.test(definition.key)) {
    throw new WhatsappTemplateRegistrationError(
      `Template key "${definition.key}" must be <module>.<name> in lower-case snake case.`
    );
  }

  if (!WHATSAPP_PURPOSES.includes(definition.purpose)) {
    throw new WhatsappTemplateRegistrationError(
      `Template "${definition.key}" has an unknown purpose.`
    );
  }

  if (!Number.isInteger(definition.version) || definition.version < 1) {
    throw new WhatsappTemplateRegistrationError(
      `Template "${definition.key}" needs a positive integer version.`
    );
  }

  if (
    definition.body.length === 0 ||
    definition.body.length > MAX_BODY_LENGTH
  ) {
    throw new WhatsappTemplateRegistrationError(
      `Template "${definition.key}" body must be 1..${MAX_BODY_LENGTH} characters.`
    );
  }

  for (const name of definition.variables) {
    if (!VARIABLE_PATTERN.test(name)) {
      throw new WhatsappTemplateRegistrationError(
        `Template "${definition.key}" has an invalid variable name "${name}".`
      );
    }
  }

  for (const secret of definition.secretVariables ?? []) {
    if (!definition.variables.includes(secret)) {
      throw new WhatsappTemplateRegistrationError(
        `Template "${definition.key}" marks "${secret}" secret but does not allow it.`
      );
    }
  }

  if (
    definition.deliveryPolicy !== undefined &&
    !WHATSAPP_DELIVERY_POLICIES.includes(definition.deliveryPolicy)
  ) {
    throw new WhatsappTemplateRegistrationError(
      `Template "${definition.key}" has an unknown delivery policy.`
    );
  }

  if (
    definition.clearContentAtEnd !== undefined &&
    typeof definition.clearContentAtEnd !== "boolean"
  ) {
    throw new WhatsappTemplateRegistrationError(
      `Template "${definition.key}" must say clearContentAtEnd with true or false.`
    );
  }

  if (definition.attachment !== undefined) {
    const allowed =
      definition.attachment === "required" &&
      definition.purpose === "transactional" &&
      definition.deliveryPolicy === "at_most_once" &&
      !definition.providerTemplate;

    if (!allowed) {
      throw new WhatsappTemplateRegistrationError(
        `Template "${definition.key}" has an attachment: it must say "required", be transactional and at_most_once, and have no provider template.`
      );
    }
  }

  for (const name of definition.multilineVariables ?? []) {
    if (!definition.variables.includes(name)) {
      throw new WhatsappTemplateRegistrationError(
        `Template "${definition.key}" marks "${name}" multi-line but does not allow it.`
      );
    }
  }

  if (
    definition.providerTemplate &&
    (definition.multilineVariables ?? []).length > 0
  ) {
    throw new WhatsappTemplateRegistrationError(
      `Template "${definition.key}" has a provider template, whose parameters are single lines: it cannot have multi-line variables.`
    );
  }

  // A security template carries a time-bound code: the code must be a secret
  // variable, or the "cleared at terminal" rule would silently not apply.
  if (
    definition.purpose === "security" &&
    (definition.secretVariables ?? []).length === 0
  ) {
    throw new WhatsappTemplateRegistrationError(
      `Security template "${definition.key}" must declare at least one secret variable.`
    );
  }

  const existing = registry.get(definition.key);

  if (existing) {
    // Re-registration of the identical definition is a no-op (a module imported
    // twice). A DIFFERENT definition under the same key is a conflict: the
    // second registrant would otherwise change the first one's wording.
    if (sameDefinition(existing, definition)) {
      return;
    }

    throw new WhatsappTemplateRegistrationError(
      `Template "${definition.key}" is already registered with a different definition.`
    );
  }

  registry.set(definition.key, Object.freeze({ ...definition }));
}

/** "Maximum 15 characters": Meta's limit for the code of an authentication template (read on 27 December 2026). */
export const META_AUTHENTICATION_CODE_MAX_LENGTH = 15;

/**
 * The variable that holds the one-time code: the template's ONLY secret one.
 * `null`: there is none, or nothing says which of several it is.
 */
export function authenticationCodeVariable(
  template: Pick<WhatsappTemplateDefinition, "secretVariables">
): string | null {
  const secrets = new Set(template.secretVariables ?? []);

  return secrets.size === 1 ? [...secrets][0]! : null;
}

export type MetaTemplateIdentity = { name: string; language: string };

/**
 * Whether a message of this template can be a Meta template at all. A template
 * parameter is one line and carries no file, and Meta's template for a code
 * takes the code and nothing else, so a `security` template must say which
 * variable that is (Issue #2254).
 */
export function acceptsMetaTemplateIdentity(
  template: WhatsappTemplateDefinition,
  purpose: WhatsappPurpose = template.purpose
): boolean {
  return (
    template.attachment === undefined &&
    (template.multilineVariables ?? []).length === 0 &&
    (purpose !== "security" || authenticationCodeVariable(template) !== null)
  );
}

/**
 * The template name Meta gets for this message, or `undefined` when there is
 * none it could be sent under. `configured` is what an operator set for the
 * sender's WABA; it replaces the declared name.
 */
export function metaTemplateIdentity(
  template: WhatsappTemplateDefinition,
  purpose: WhatsappPurpose,
  configured?: MetaTemplateIdentity
): MetaTemplateIdentity | undefined {
  return acceptsMetaTemplateIdentity(template, purpose)
    ? (configured ?? template.providerTemplate)
    : undefined;
}

let loadedDescriptors = new WeakSet<ModuleDescriptor>();

/**
 * Registers every template a not-yet-seen module descriptor declares. Cheap and
 * idempotent: a descriptor is processed once, so a module added after startup
 * (a test, a composition) is still picked up by the next lookup.
 */
export function loadDescriptorWhatsappTemplates(): void {
  for (const module of requireExtensionPointModules(
    "The WhatsApp template registry"
  )) {
    if (loadedDescriptors.has(module)) {
      continue;
    }

    for (const template of module.whatsappTemplates ?? []) {
      registerWhatsappTemplate({ ...template });
    }

    loadedDescriptors.add(module);
  }
}

export function getWhatsappTemplate(
  key: string
): WhatsappTemplateDefinition | undefined {
  // A built-in (or already loaded) key needs no descriptor; anything else can
  // only come from one, so a process without a source fails loudly here.
  const known = registry.get(key);

  if (known) {
    return known;
  }

  loadDescriptorWhatsappTemplates();

  return registry.get(key);
}

export function listWhatsappTemplates(): WhatsappTemplateDefinition[] {
  loadDescriptorWhatsappTemplates();

  return [...registry.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Test seam only. */
export function resetWhatsappTemplatesForTests(): void {
  registry.clear();
  loadedDescriptors = new WeakSet<ModuleDescriptor>();
  registerBuiltInTemplates();
}

/**
 * Control characters can split a message or smuggle formatting into a provider
 * request, so they become a space. A multi-line variable keeps its line breaks,
 * and only those. Nothing is cut here: a text that is too long is reported by
 * the renderer (`tooLong`), so nobody receives half a message.
 */
function sanitizeValue(value: unknown, multiline: boolean): string {
  if (typeof value !== "string") {
    return "";
  }

  return (
    multiline
      ? value
          .replace(/\r\n?/g, "\n")
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ")
      : // eslint-disable-next-line no-control-regex
        value.replace(/[\u0000-\u001f\u007f]+/g, " ")
  ).trim();
}

export type RenderedWhatsappMessage = {
  body: string;
  /** The variables that survived the allow-list, as stored on the row. */
  variables: Record<string, string>;
  /** Names the caller supplied that the allow-list dropped. Reported, not stored. */
  droppedVariables: string[];
  /** Allow-listed values in the template's declared order, for template parameters. */
  parameters: string[];
  /**
   * What is over its limit: variable names, or `body` for the whole text. Not
   * empty means the message must be refused, never sent shortened.
   */
  tooLong: string[];
  containsSecret: boolean;
};

export function renderWhatsappTemplate(
  template: WhatsappTemplateDefinition,
  supplied: Record<string, string>
): RenderedWhatsappMessage {
  const allowed = new Set(template.variables);
  const variables: Record<string, string> = {};
  const droppedVariables: string[] = [];
  const multiline = new Set(template.multilineVariables ?? []);
  const tooLong: string[] = [];

  for (const [name, value] of Object.entries(supplied ?? {})) {
    if (allowed.has(name)) {
      const text = sanitizeValue(value, multiline.has(name));
      const limit = multiline.has(name) ? MAX_BODY_LENGTH : MAX_VARIABLE_LENGTH;

      if (text.length > limit) {
        tooLong.push(name);
      }

      variables[name] = text;
    } else {
      droppedVariables.push(name);
    }
  }

  const body = template.body.replace(
    /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g,
    (_match, name: string) => (allowed.has(name) ? (variables[name] ?? "") : "")
  );

  const maxBody = template.attachment
    ? WHATSAPP_CAPTION_MAX_LENGTH
    : MAX_BODY_LENGTH;

  if (body.length > maxBody) {
    tooLong.push("body");
  }

  return {
    body,
    variables,
    droppedVariables,
    tooLong,
    parameters: template.variables.map((name) => variables[name] ?? ""),
    containsSecret:
      template.purpose === "security" ||
      (template.secretVariables ?? []).length > 0
  };
}

function registerBuiltInTemplates(): void {
  registerWhatsappTemplate({
    key: "system.notice",
    version: 1,
    purpose: "transactional",
    body: "{{message}}",
    variables: ["message"]
  });
}

registerBuiltInTemplates();
