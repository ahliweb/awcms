/**
 * What a file with a WhatsApp reply may be (Issue #2342). The whole path is in
 * `tests/integration/whatsapp-attachment.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  isValidWhatsappAttachment,
  matchesWhatsappAttachment
} from "../src/modules/whatsapp-delivery/domain/whatsapp-attachment";
import {
  registerWhatsappTemplate,
  type WhatsappTemplateDefinition
} from "../src/modules/whatsapp-delivery/domain/whatsapp-templates";

const MB = 1024 * 1024;
const good = {
  source: "it_file.store",
  reference: "0b9c7f1e-1111-4222-8333-444455556666",
  mimeType: "application/pdf",
  sizeBytes: 1000,
  sha256: "a".repeat(64),
  displayName: "Penawaran Bu Sari (final).pdf",
  scannedClean: true
};

describe("the attachment a caller passes", () => {
  test.each([
    ["a PDF", {}],
    ["a PDF at the limit", { sizeBytes: 16 * MB }],
    ["a JPEG", { mimeType: "image/jpeg", displayName: "a.JPEG" }],
    [
      "a PNG at the limit",
      { mimeType: "image/png", displayName: "b.png", sizeBytes: 5 * MB }
    ],
    ["a name in another script", { displayName: "見積書.pdf" }]
  ])("%s is accepted", (_what, over) => {
    expect(isValidWhatsappAttachment({ ...good, ...over })).toBe(true);
  });

  test.each([
    ["not scanned", { scannedClean: false }],
    ["scanned as text", { scannedClean: "true" }],
    ["an unknown key", { url: "https://example.test/a.pdf" }],
    ["a type Meta does not get from us", { mimeType: "text/html" }],
    ["a type from the prototype", { mimeType: "toString" }],
    ["an empty file", { sizeBytes: 0 }],
    ["half a byte", { sizeBytes: 1.5 }],
    ["a PDF over 16 MB", { sizeBytes: 16 * MB + 1 }],
    [
      "a picture over 5 MB",
      {
        mimeType: "image/jpeg",
        displayName: "a.jpg",
        sizeBytes: 5 * MB + 1
      }
    ],
    ["a URL as reference", { reference: "https://example.test/a" }],
    ["a path as reference", { reference: "../a" }],
    ["an empty reference", { reference: "" }],
    ["a hash in capitals", { sha256: "A".repeat(64) }],
    ["a name of another type", { displayName: "a.exe" }],
    ["a name without extension", { displayName: "quotation" }],
    ["only an extension", { displayName: ".pdf" }],
    ["a path as name", { displayName: "a/b.pdf" }],
    ["a line break in the name", { displayName: "a\nb.pdf" }],
    ["a turned-around name", { displayName: "a\u202efdp.exe.pdf" }],
    ["a name that is too long", { displayName: `${"a".repeat(197)}.pdf` }]
  ])("%s is refused", (_what, over) => {
    expect(isValidWhatsappAttachment({ ...good, ...over })).toBe(false);
  });

  test("a missing field, and something that is no object, are refused", () => {
    for (const key of Object.keys(good)) {
      const { [key as keyof typeof good]: _gone, ...rest } = good;

      expect(isValidWhatsappAttachment(rest)).toBe(false);
    }

    for (const value of [null, undefined, "a", [good]]) {
      expect(isValidWhatsappAttachment(value)).toBe(false);
    }
  });
});

describe("the file the source hands over", () => {
  const file = new TextEncoder().encode("%PDF-1.7 body");
  const expected = {
    mimeType: "application/pdf",
    sizeBytes: file.byteLength,
    sha256: new Bun.CryptoHasher("sha256").update(file).digest("hex")
  };

  test("only the exact file matches", () => {
    expect(matchesWhatsappAttachment(file, expected)).toBe(true);
    expect(matchesWhatsappAttachment(file.slice(1), expected)).toBe(false);
    expect(
      matchesWhatsappAttachment(file, { ...expected, mimeType: "image/png" })
    ).toBe(false);
    expect(
      matchesWhatsappAttachment(file, { ...expected, sha256: "0".repeat(64) })
    ).toBe(false);
  });
});

describe("a template with a file", () => {
  const template: WhatsappTemplateDefinition = {
    key: "it_file.unit",
    version: 1,
    purpose: "transactional",
    body: "{{text}}",
    variables: ["text"],
    deliveryPolicy: "at_most_once",
    attachment: "required"
  };

  test("is registered only when it is never sent twice, and is a reply", () => {
    expect(() => registerWhatsappTemplate(template)).not.toThrow();

    for (const over of [
      { deliveryPolicy: undefined },
      { deliveryPolicy: "at_least_once" },
      { purpose: "marketing" },
      { providerTemplate: { name: "a", language: "id" } },
      { attachment: "optional" }
    ]) {
      expect(() =>
        registerWhatsappTemplate({
          ...template,
          key: "it_file.bad",
          ...over
        } as WhatsappTemplateDefinition)
      ).toThrow(/attachment/);
    }
  });
});
