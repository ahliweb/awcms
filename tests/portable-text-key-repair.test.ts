import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { validateContentJsonField } from "../src/modules/blog-content/domain/content-validation";
import {
  createKeyMinter,
  repairPortableTextKeys
} from "../src/modules/blog-content/domain/portable-text-key-repair";

const repair = (doc: unknown, mint = createKeyMinter()) =>
  repairPortableTextKeys(doc, mint);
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

    const result = repair(doc);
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
    const result = repair(doc);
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
    const unchanged = repair(doc);
    expect(unchanged.changed).toBe(false);
    expect(unchanged.document).toBe(doc);

    const dup = [block("b1"), block("b1")];
    const once = repair(dup);
    const twice = repair(once.document);
    expect(twice.changed).toBe(false);
    expect(twice.document).toBe(once.document);
  });

  test("opaque nodes with unique keys stay byte-identical", () => {
    const doc = [block("b1"), gallery, block("b1")];
    const result = repair(doc);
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
    expect(repair("nope").changed).toBe(false);
    expect(repair([null, 3, block("b0")]).changed).toBe(false);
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
    expect(src).toMatch(/repairEditorRows\(/);
    expect(src).toMatch(/data\.key = state\.key/);
  });

  test("preview overlay reserves keys and repairs the loaded document", () => {
    const src = read("src/lib/ui/blog-preview-overlay.ts");
    expect(src).toMatch(/reserveEditorKeys\(/);
    expect(src).toMatch(/body = repairPortableTextKeys\(body, /);
  });

  test("revision restore repairs then re-validates the restored body", () => {
    const src = read(
      "src/pages/api/v1/blog/posts/[id]/revisions/[revisionId]/restore.ts"
    );
    expect(src).toMatch(/prepareRestoredBody\(rawRestoredBody\)/);
    expect(src).toMatch(/restoredBody = prepared\.body/);
    // The persisted body is the repaired one, never the raw revision body.
    expect(src).toMatch(/bodyPortableText: restoredBody\b/);
    expect(src).toMatch(/if \(!prepared\.ok\) \{\s*return fail\(\s*422/);
  });

  test("legacy import refuses (per article) a body the validator rejects", () => {
    const src = read("scripts/blog-legacy-import.ts");
    expect(src).toMatch(/validatePortableTextDocument\(/);
  });
});

import { MAX_PORTABLE_TEXT_MARKDEFS_PER_BLOCK } from "../src/modules/blog-content/domain/portable-text-validation";

describe("repair is linear (no quadratic work on a hostile document)", () => {
  const defs = (n: number, dup: boolean) =>
    Array.from({ length: n }, (_, i) => ({
      _type: "link",
      _key: dup ? `k${i % 10}` : `k${i}`,
      href: "/a"
    }));

  test("100k unique and 100k duplicated markDefs finish quickly", () => {
    for (const dup of [false, true]) {
      const doc = [block("b0", { markDefs: defs(100_000, dup) })];
      const start = performance.now();
      const result = repair(doc);
      const ms = performance.now() - start;
      expect(ms).toBeLessThan(500);
      if (dup) {
        expect(
          (result.document as { markDefs: unknown[] }[])[0]?.markDefs
        ).toHaveLength(10);
      }
    }
  });

  test("many blocks with many duplicate keys stay fast and become valid", () => {
    const doc = Array.from({ length: 2000 }, () => block("b1"));
    const start = performance.now();
    const result = repair(doc);
    expect(performance.now() - start).toBeLessThan(500);
    expect(validatePortableTextDocument(result.document).valid).toBe(true);
  });

  test("the last markDef still wins and key-less entries are not deduped", () => {
    const doc = [
      block("b0", {
        markDefs: [
          { _type: "link", href: "/x" },
          { _type: "link", href: "/y" },
          { _type: "link", _key: "k", href: "/1" },
          { _type: "link", _key: "k", href: "/2" }
        ]
      })
    ];
    const out = repair(doc).document as {
      markDefs: { href: string }[];
    }[];
    expect(out[0]?.markDefs.map((d) => d.href)).toEqual(["/x", "/y", "/2"]);
  });

  test("the validator caps markDefs per block", () => {
    const tooMany = Array.from(
      { length: MAX_PORTABLE_TEXT_MARKDEFS_PER_BLOCK + 1 },
      (_, i) => ({ _type: "link", _key: `k${i}`, href: "/a" })
    );
    const result = validatePortableTextDocument([
      block("b0", { markDefs: tooMany })
    ]);
    expect(result.valid).toBe(false);
    const start = performance.now();
    validatePortableTextDocument([block("b0", { markDefs: tooMany })]);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("videoNews caption is multi-line, title and sourceLabel are not", () => {
  const video = (extra: Record<string, unknown>) => [
    {
      _type: "videoNews",
      _key: "v",
      provider: "youtube",
      videoId: "abc",
      ...extra
    }
  ];

  test("caption keeps newline and tab", () => {
    expect(
      validatePortableTextDocument(video({ caption: "a\nb\tc" })).valid
    ).toBe(true);
  });

  test("title and sourceLabel refuse a newline", () => {
    expect(validatePortableTextDocument(video({ title: "a\nb" })).valid).toBe(
      false
    );
    expect(
      validatePortableTextDocument(video({ sourceLabel: "a\nb" })).valid
    ).toBe(false);
  });
});

import { repairEditorRows } from "../src/lib/ui/portable-text-editor";
import {
  resetEditorKeysForTests,
  nextEditorKey
} from "../src/lib/ui/portable-text-editor";

describe("repairEditorRows (what blog.astro writes back to the rows)", () => {
  test("duplicate block keys and markDefs are repaired, unique rows untouched", () => {
    resetEditorKeysForTests();
    const rows = [
      { key: "b1", markdefs: "[]" },
      {
        key: "b1",
        markdefs: JSON.stringify([
          { _type: "link", _key: "k1", href: "/a" },
          { _type: "link", _key: "k1", href: "/b" }
        ])
      },
      { opaque: JSON.stringify({ _type: "gallery", _key: "b1", items: [] }) },
      { key: "b9", markdefs: "[]" }
    ];
    const out = repairEditorRows(rows, nextEditorKey);
    expect(out[0]).toBe(rows[0]);
    expect(out[3]).toBe(rows[3]);
    expect(out[1]?.key).not.toBe("b1");
    expect(JSON.parse(out[1]?.markdefs ?? "[]")).toEqual([
      { _type: "link", _key: "k1", href: "/b" }
    ]);
    expect(JSON.parse(out[2]?.opaque ?? "{}")._key).not.toBe("b1");
    expect(JSON.parse(out[2]?.opaque ?? "{}").items).toEqual([]);
    const keys = [
      out[0]?.key,
      out[1]?.key,
      JSON.parse(out[2]?.opaque ?? "{}")._key,
      out[3]?.key
    ];
    expect(new Set(keys).size).toBe(4);
  });

  test("returns the same array when nothing needs repair, tolerates junk rows", () => {
    resetEditorKeysForTests();
    const rows = [{ key: "b1", markdefs: "[]" }, { opaque: "not json" }];
    expect(repairEditorRows(rows, nextEditorKey)).toBe(rows);
  });
});
