/**
 * The six fixed sections of the platform ("System") sidebar menu (Issue #1781).
 *
 * The owner/platform admin profile is the System menu. Its entries belong to
 * many modules, so each platform module's navigation entries name one of these
 * keys through `ModuleNavigationEntry.sectionLabelKey` with
 * `sectionScope: "shared"` (module contract 4.20.0), and the shell gathers them
 * into the same six folds on every deployment — with no product-specific path
 * map behind a seam, which only worked while a product hard-coded the platform's
 * paths.
 *
 * The keys live in `_shared` because a module may import `_shared` but never
 * another module, and `module-management/domain/sidebar-menu.ts` (headings and
 * order) must read the same strings. The English headings and the fixed order
 * are in that file; the Indonesian text is in `locales/id.po`.
 */
export const PLATFORM_SECTION_TENANT = "admin.layout.section_system_tenant";
export const PLATFORM_SECTION_ACCESS = "admin.layout.section_system_access";
export const PLATFORM_SECTION_AUDIT = "admin.layout.section_system_audit";
export const PLATFORM_SECTION_DATA = "admin.layout.section_system_data";
export const PLATFORM_SECTION_PLATFORM = "admin.layout.section_system_platform";
export const PLATFORM_SECTION_EMAIL = "admin.layout.section_system_email";

/** The fixed top-to-bottom order of the six platform sections. */
export const PLATFORM_SECTION_ORDER: readonly string[] = [
  PLATFORM_SECTION_TENANT,
  PLATFORM_SECTION_ACCESS,
  PLATFORM_SECTION_AUDIT,
  PLATFORM_SECTION_DATA,
  PLATFORM_SECTION_PLATFORM,
  PLATFORM_SECTION_EMAIL
];
