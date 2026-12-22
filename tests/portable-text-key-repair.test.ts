import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { validateContentJsonField } from "../src/modules/blog-content/domain/content-validation";
import { repairPortableTextKeys } from "../src/modules/blog-content/domain/portable-text-key-repair";
import { validatePortableTextDocument } from "../src/modules/blog-content/domain/portable-text-validation";
import { collectDocumentKeys } from "../src/lib/ui/portable-text-editor";

function block(key: string, extra: Record<string, unknown> = {}) {
  return {
    _type: "block",
    _key: key,
    style: "normal",
    children: [{ _type: "span", _key: `${key}s0`, text: "x", marks: [] }],
    markDefs: [],
    ...extra
  };
}

const gallery = {
  _type: "gallery",
  _key: "g1",
  items: [{ mediaType: "image", url: "https://x.test/a.png", caption: "c" }]
};

describe("repairPortableTextKeys", () => {
  test("a document with duplicate block keys becomes valid", () => {
    const doc = [block("b0"), block("b1"), block("b1"), block("b1")];
    expect(validatePortableTextDocument(doc).valid).toBe(false);

    const result = repairPortableTextKeys(doc);
    expect(result.changed).toBe(true);
    expect(validatePortableTextDocument(result.document).valid).toBe(true);
    // The first holder keeps its key.
    expect((result.document as { _key: string }[])[1]?._key).toBe("b1");
  });

  test("duplicate span keys are renamed, markDef duplicates keep the LAST definition (renderer semantics)", () => {
    const doc = [
      block("b0", {
        children: [
          { _type: "span", _key: "s", text: "a", marks: ["k1"] },
          { _type: "span", _key: "s", text: "b", marks: [] }
        ],
        markDefs: [
          { _type: "link", _key: "k1", href: "/old" },
          { _type: "link", _key: "k1", href: "/new" }
        ]
      })
    ];
    const result = repairPortableTextKeys(doc);
    expect(validatePortableTextDocument(result.document).valid).toBe(true);
    const fixed = (result.document as Record<string, unknown>[])[0] as {
      markDefs: Record<string, unknown>[];
      children: { marks: string[] }[];
    };
    expect(fixed.markDefs).toEqual([
      { _type: "link", _key: "k1", href: "/new" }
    ]);
    // The mark still points at k1, which still renders as the last definition.
    expect(fixed.children[0]?.marks).toEqual(["k1"]);
  });

  test("is idempotent and leaves unique keys alone, by reference", () => {
    const doc = [block("b0"), gallery, block("b2")];
    const unchanged = repairPortableTextKeys(doc);
    expect(unchanged.changed).toBe(false);
    expect(unchanged.document).toBe(doc);

    const dup = [block("b1"), block("b1")];
    const once = repairPortableTextKeys(dup);
    const twice = repairPortableTextKeys(once.document);
    expect(twice.changed).toBe(false);
    expect(twice.document).toBe(once.document);
  });

  test("opaque nodes with unique keys stay byte-identical", () => {
    const doc = [block("b1"), gallery, block("b1")];
    const result = repairPortableTextKeys(doc);
    const out = result.document as unknown[];
    expect(out[1]).toBe(gallery);
    expect(JSON.stringify(out[1])).toBe(JSON.stringify(gallery));
    expect(validatePortableTextDocument(out).valid).toBe(true);
  });

  test("a minted key avoids every existing key (injectable minter)", () => {
    const doc = [block("b1"), block("b1"), block("b2")];
    const result = repairPortableTextKeys(doc, (prefix, taken) => {
      let n = 1;
      while (taken.has(`${prefix}${n}`)) n += 1;
      return `${prefix}${n}`;
    });
    const keys = (result.document as { _key: string }[]).map((n) => n._key);
    expect(new Set(keys).size).toBe(3);
  });

  test("non-arrays and junk entries pass through", () => {
    expect(repairPortableTextKeys("nope").changed).toBe(false);
    expect(repairPortableTextKeys([null, 3, block("b0")]).changed).toBe(false);
  });
});

describe("collectDocumentKeys is bounded to the two known levels", () => {
  test("does not descend into children of a span", () => {
    const doc = [
      block("b0", {
        children: [
          {
            _type: "span",
            _key: "sp",
            text: "",
            marks: [],
            children: [{ _key: "deep" }]
          }
        ]
      })
    ];
    expect(collectDocumentKeys(doc)).not.toContain("deep");
  });
});

describe("validator: structured text fields and actionable messages", () => {
  const zw = "a\u200Bb";

  test("videoNews title, caption and sourceLabel reject invisible characters", () => {
    for (const field of ["title", "caption", "sourceLabel"]) {
      const node = {
        _type: "videoNews",
        _key: "v",
        provider: "youtube",
        videoId: "abc",
        [field]: zw
      };
      const result = validatePortableTextDocument([node]);
      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).toContain(`${field}`);
    }
  });

  test("single-line fields refuse a newline that span text would allow", () => {
    const node = {
      _type: "videoNews",
      _key: "v",
      provider: "youtube",
      videoId: "abc",
      title: "a\nb"
    };
    expect(validatePortableTextDocument([node]).valid).toBe(false);
    expect(
      validatePortableTextDocument([
        block("b0", {
          children: [{ _type: "span", _key: "s", text: "a\nb", marks: [] }]
        })
      ]).valid
    ).toBe(true);
  });

  test("markDef href and gallery url reject invisible characters", () => {
    const link = block("b0", {
      markDefs: [{ _type: "link", _key: "k", href: "/a\u200Bb" }]
    });
    expect(validatePortableTextDocument([link]).valid).toBe(false);
    const g = {
      _type: "gallery",
      _key: "g",
      items: [{ mediaType: "image", url: "https://x.test/\u202Ea.png" }]
    };
    expect(validatePortableTextDocument([g]).valid).toBe(false);
  });

  test("messages name the 1-based block number a writer can see", () => {
    const result = validatePortableTextDocument([block("b0"), block("b0")]);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors[0]?.message).toContain("Block 2");
    }
  });
});

describe("contentJson.blocks text (PATCH/POST that sends only contentJson)", () => {
  test("rejects invisible characters in block text and list items", () => {
    expect(
      validateContentJsonField({
        blocks: [{ type: "paragraph", text: "a\u200Bb" }]
      })
    ).not.toBeNull();
    expect(
      validateContentJsonField({
        blocks: [{ type: "list", items: ["ok", "a\u202Eb"] }]
      })
    ).not.toBeNull();
  });

  test("accepts clean text including newline and an envelope without blocks", () => {
    expect(
      validateContentJsonField({
        blocks: [{ type: "paragraph", text: "a\nb 😀" }]
      })
    ).toBeNull();
    expect(validateContentJsonField({ other: 1 })).toBeNull();
  });
});

describe("wiring contracts (a removed call must turn these red)", () => {
  const read = (p: string) => readFileSync(p, "utf8");

  test("admin blog editor reserves keys and repairs loaded rows", () => {
    const src = read("src/pages/admin/blog.astro");
    expect(src).toMatch(/reserveEditorKeys\(/);
    expect(src).toMatch(/repairPortableTextKeys\(/);
    expect(src).toMatch(/nextEditorKey/);
  });

  test("preview overlay reserves keys and repairs the loaded document", () => {
    const src = read("src/lib/ui/blog-preview-overlay.ts");
    expect(src).toMatch(/reserveEditorKeys\(/);
    expect(src).toMatch(/repairPortableTextKeys\(/);
  });

  test("revision restore repairs then re-validates the restored body", () => {
    const src = read(
      "src/pages/api/v1/blog/posts/[id]/revisions/[revisionId]/restore.ts"
    );
    expect(src).toMatch(/repairPortableTextKeys\(/);
    expect(src).toMatch(/validatePortableTextDocument\(/);
  });

  test("legacy import refuses (per article) a body the validator rejects", () => {
    const src = read("scripts/blog-legacy-import.ts");
    expect(src).toMatch(/validatePortableTextDocument\(/);
  });
});
