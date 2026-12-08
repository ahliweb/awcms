/**
 * Source contract for Issue #1726: create/edit forms of the System screens sit
 * in `AdminFormCard` (a titled card with a footer for the action), never as a
 * bare `.admin-form` placed on the page.
 *
 * Pure source-text assertions: no database, no rendering.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

/** Screen -> the form ids that must be rendered through the card. */
const CARDED: Record<string, string[]> = {
  "src/pages/admin/invitations.astro": ["create-invitation-form"],
  "src/pages/admin/machine-credentials.astro": ["issue-credential-form"],
  "src/pages/admin/partner-registry.astro": ["register-partner-form"],
  "src/pages/admin/partners.astro": [
    "engage-partner-form",
    "approve-grant-form"
  ],
  "src/pages/admin/email-suppression.astro": ["add-suppression-form"],
  // Issue #1796.
  "src/pages/admin/social-publishing/rules.astro": ["social-rules-add-form"],
  "src/pages/admin/subject-requests.astro": ["subject-erase-form"]
};

describe("Issue #1726: System create/edit forms are form cards", () => {
  for (const [file, formIds] of Object.entries(CARDED)) {
    test(`${file} renders its form through AdminFormCard`, async () => {
      const source = await readFile(file, "utf8");
      expect(source).toMatch(
        /import AdminFormCard from "(\.\.\/)+components\/AdminFormCard\.astro"/
      );
      for (const id of formIds) {
        expect(source).toContain(`formId="${id}"`);
        // No bare form of the same id is left on the page.
        expect(source).not.toContain(`<form id="${id}"`);
      }
      // The action belongs in the card footer.
      expect(source).toContain('<Fragment slot="actions">');
    });
  }

  test("the card has a heading, a footer for the action and an optional aside", async () => {
    const card = await readFile("src/components/AdminFormCard.astro", "utf8");
    expect(card).toContain("admin-form-card-title");
    expect(card).toContain("admin-form-card-footer");
    expect(card).toContain('<slot name="actions" />');
    expect(card).toContain('<slot name="aside" />');
    expect(card).toContain("aria-labelledby={headingId}");
  });

  test("the layout is one column until there is room for the aside (360 px included)", async () => {
    const css = await readFile("src/styles/admin.css", "utf8");
    expect(css).toMatch(
      /\.admin-form-card-layout \{[^}]*grid-template-columns: minmax\(0, 1fr\);/
    );
    expect(css).toMatch(
      /@media \(min-width: 56rem\) \{\s*\.admin-form-card-layout--aside \{[^}]*grid-template-columns: minmax\(0, 42rem\) minmax\(0, 20rem\);/
    );
  });
});
