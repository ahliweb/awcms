// @e2e-wave: write
/**
 * The body of a page from `/admin/blog-pages`: written on the create form, and
 * edited in the block editor the post screen uses (Issue #2424).
 */
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Locator, type Page } from "@playwright/test";

import { actAndAwaitReload } from "./support/e2e-reload";

const seeded = Boolean(
  process.env.E2E_TENANT_ID &&
  process.env.E2E_LOGIN_IDENTIFIER &&
  process.env.E2E_PASSWORD
);

const run = Date.now().toString(36);
const PAGES = "/api/v1/blog/pages";

type Block = { _key: string; children?: { text: string; marks: string[] }[] };
type StoredPage = {
  title: string;
  contentJson: { blocks?: unknown };
  bodyPortableText: Block[];
};

async function api<T>(
  page: Page,
  method: "GET" | "POST" | "PATCH",
  path: string,
  data?: unknown
): Promise<T> {
  const response = await page.request.fetch(path, { method, data });
  const text = await response.text();

  expect(
    response.ok(),
    `${method} ${path} -> ${response.status()}: ${text}`
  ).toBe(true);

  return (JSON.parse(text) as { data: T }).data;
}

function block(
  key: string,
  children: [text: string, ...marks: string[]][],
  more: object = {}
) {
  return {
    _type: "block",
    _key: key,
    style: "normal",
    children: children.map(([text, ...marks], index) => ({
      _type: "span",
      _key: `${key}s${index}`,
      text,
      marks
    })),
    markDefs: [],
    ...more
  };
}

const link = (key: string, href: string) => ({
  _type: "link",
  _key: key,
  href
});

async function createPage(
  page: Page,
  slug: string,
  bodyPortableText: unknown[]
): Promise<string> {
  const { id } = await api<{ id: string }>(page, "POST", PAGES, {
    title: `Page ${slug}`,
    slug: `${slug}-${run}`,
    bodyPortableText
  });

  return id;
}

/**
 * Sends the form and answers the status. Not the body: a success reloads the
 * screen, and the browser then no longer has it.
 */
async function send(
  page: Page,
  method: "POST" | "PATCH",
  button: string
): Promise<number> {
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === method && response.url().includes(PAGES)
  );
  await page.locator(button).click();

  return (await answered).status();
}

/** Saves the edit form, reloads the screen and answers the stored page. */
async function save(page: Page, id: string): Promise<StoredPage> {
  await actAndAwaitReload(page, async () => {
    expect(await send(page, "PATCH", "#page-edit-submit")).toBe(200);
  });
  await page.goto(`/admin/blog-pages?edit=${id}`);

  return api<StoredPage>(page, "GET", `${PAGES}/${id}`);
}

const blocks = (page: Page): Locator =>
  page.locator("#edit-body-rows .pt-block");

/** Selects the last word of a block with the keyboard. */
async function selectLastWord(target: Locator, word: string): Promise<void> {
  await target.click();
  await target.press("End");
  for (const _ of word) await target.press("Shift+ArrowLeft");
}

/** Moves the focus back to a toolbar control with the keyboard alone. */
async function tabBackTo(page: Page, selector: string): Promise<void> {
  const control = page.locator(selector);
  for (let steps = 0; steps < 15; steps += 1) {
    await page.keyboard.press("Shift+Tab");
    if (await control.evaluate((node) => node === document.activeElement))
      break;
  }
  await expect(control).toBeFocused();
}

const texts = (stored: StoredPage) =>
  stored.bodyPortableText.map((node) =>
    node.children!.map(({ text }) => text).join("|")
  );

test.describe("the body of a page", () => {
  test.skip(!seeded, "requires a seeded tenant");

  test("a new page is stored with the paragraphs that were typed", async ({
    page
  }) => {
    await page.goto("/admin/blog-pages");
    await page.locator("#create-title-field").fill("Tentang kami");
    await page.locator("#create-slug").fill(`tentang-${run}`);
    await page.locator("#create-body").fill("Paragraf satu.\n\nParagraf dua.");

    expect(await send(page, "POST", "#page-create-submit")).toBe(200);
    const row = page.locator("tr[data-page-row]", {
      hasText: `tentang-${run}`
    });
    await expect(row).toHaveCount(1);
    const id = await row.getAttribute("data-page-row");

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await expect(blocks(page)).toHaveText(["Paragraf satu.", "Paragraf dua."]);
  });

  test("an edited paragraph is read back, and nothing else changes", async ({
    page
  }) => {
    const body = [
      block("t1", [["Layanan"]], { style: "h2" }),
      block("p1", [["Isi lama."]]),
      block(
        "p2",
        [["Tebal", "strong"], [" dan "], ["tautan", "k1"], ["miring", "em"]],
        { markDefs: [link("k1", "https://example.com/a")] }
      ),
      block("l1", [["Butir"]], { listItem: "bullet", level: 1 }),
      block("l2", [["Butir dalam"]], { listItem: "bullet", level: 2 }),
      {
        _type: "gallery",
        _key: "g1",
        items: [
          {
            mediaType: "image",
            url: "https://cdn.example.com/a.jpg",
            altText: "Foto"
          }
        ]
      }
    ];
    const id = await createPage(page, "sunting", body);
    const before = await api<StoredPage>(page, "GET", `${PAGES}/${id}`);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await blocks(page).nth(1).fill("Isi baru.");
    const stored = await save(page, id);

    await expect(blocks(page).nth(1)).toHaveText("Isi baru.");
    await expect(page.locator(".pt-row--opaque")).toHaveCount(1);
    expect(stored.bodyPortableText).toEqual(
      before.bodyPortableText.map((node) =>
        node._key === "p1" ? block("p1", [["Isi baru."]]) : node
      )
    );
  });

  test("the toolbar works with the keyboard alone", async ({ page }) => {
    const id = await createPage(page, "papan-ketik", [
      block("p1", [["Kata tebal"]])
    ]);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await selectLastWord(blocks(page).first(), "tebal");
    await tabBackTo(page, '.pt-mark[data-mark="strong"]');
    await page.keyboard.press("Enter");

    const stored = await save(page, id);
    expect(
      stored.bodyPortableText[0]!.children!.map(({ text, marks }) => [
        text,
        marks
      ])
    ).toEqual([
      ["Kata ", []],
      ["tebal", ["strong"]]
    ]);
  });

  test("a link and a list are made with the keyboard alone", async ({
    page
  }) => {
    const id = await createPage(page, "papan-ketik-2", [
      block("p1", [["Kata tautan"]])
    ]);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await selectLastWord(blocks(page).first(), "tautan");
    await tabBackTo(page, ".pt-link");
    page.once("dialog", (dialog) => dialog.accept("https://example.com/baru"));
    await page.keyboard.press("Enter");
    await tabBackTo(page, '.pt-list[data-list="bullet"]');
    await page.keyboard.press("Space");

    const [stored] = (await save(page, id)).bodyPortableText as (Block & {
      listItem?: string;
      markDefs: { _key: string; href: string }[];
    })[];
    expect(stored!.listItem).toBe("bullet");
    expect(stored!.markDefs).toMatchObject([
      { href: "https://example.com/baru" }
    ]);
    expect(stored!.children![1]).toMatchObject({
      text: "tautan",
      marks: [stored!.markDefs[0]!._key]
    });
  });

  test("Enter starts a new block, also in the middle of a link", async ({
    page
  }) => {
    const id = await createPage(page, "enter", [
      block("h1", [["Judul"]], { style: "h2" }),
      block("p1", [["awal "], ["dua kata", "k1"], [" akhir"]], {
        listItem: "bullet",
        level: 2,
        markDefs: [link("k1", "https://example.com/a")]
      })
    ]);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await blocks(page).first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Isi");
    await blocks(page).nth(2).click();
    await page.keyboard.press("End");
    for (const _ of " kata akhir") await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");

    const stored = await save(page, id);
    expect(texts(stored)).toEqual([
      "Judul",
      "Isi",
      "awal |dua",
      " kata| akhir"
    ]);
    expect(stored.bodyPortableText).toMatchObject([
      { style: "h2" },
      { style: "normal" },
      { listItem: "bullet", level: 2, markDefs: [{ _key: "k1" }] },
      { listItem: "bullet", level: 2, markDefs: [{ _key: "k1" }] }
    ]);
    expect(new Set(stored.bodyPortableText.map(({ _key }) => _key)).size).toBe(
      4
    );
  });

  test("Enter leaves the blocks alone while a word is composed or two blocks are selected", async ({
    page
  }) => {
    const id = await createPage(page, "ime", [
      block("p1", [["satu"]]),
      block("p2", [["dua"]])
    ]);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await blocks(page).first().click();
    // Safari reports the Enter that confirms a composition only by this code.
    await blocks(page)
      .first()
      .evaluate((element) => {
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            keyCode: 229,
            bubbles: true
          })
        );
      });
    await expect(blocks(page)).toHaveText(["satu", "dua"]);

    await blocks(page)
      .first()
      .evaluate((element) => {
        const other = document.querySelectorAll(".pt-block")[1]!;
        window
          .getSelection()!
          .setBaseAndExtent(element.firstChild!, 2, other.firstChild!, 1);
        element.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
        );
      });
    await expect(blocks(page)).toHaveText(["satu", "dua"]);
  });

  test("a line break and pasted lines keep the words apart", async ({
    page
  }) => {
    const id = await createPage(page, "baris", [block("p1", [["satu"]])]);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await blocks(page).first().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("dua");
    await blocks(page)
      .first()
      .evaluate((element) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", " tiga\nempat\n\nlima");
        element.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true })
        );
      });

    const [line] = texts(await save(page, id));
    expect(line!.split(/\s+/)).toEqual([
      "satu",
      "dua",
      "tiga",
      "empat",
      "lima"
    ]);
  });

  test("a new link and a new block take no key that is in use", async ({
    page
  }) => {
    const id = await createPage(page, "tautan", [
      block("b1", [["lama", "k1"], [" dan baru"]], {
        markDefs: [link("k1", "https://example.com/lama")]
      })
    ]);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await selectLastWord(blocks(page).first(), "baru");
    page.once("dialog", (dialog) => dialog.accept("https://example.com/baru"));
    await page.locator(".pt-link").click();
    await page.locator(".pt-add").click();
    await page.keyboard.type("Paragraf tambahan.");

    const { bodyPortableText } = await save(page, id);
    const [first, second] = bodyPortableText as (Block & {
      markDefs: { _key: string; href: string }[];
    })[];
    const href = (word: string) => {
      const mark = first!.children!.find(({ text }) => text === word)?.marks[0];
      return first!.markDefs.filter(({ _key }) => _key === mark);
    };
    expect(href("lama")).toMatchObject([{ href: "https://example.com/lama" }]);
    expect(href("baru")).toMatchObject([{ href: "https://example.com/baru" }]);
    expect(second!._key).not.toBe("b1");
    expect(second!.children![0]!.text).toBe("Paragraf tambahan.");
  });

  test("a refusal names the block and the reason, and keeps what was typed", async ({
    page
  }) => {
    const id = await createPage(page, "tolak", [
      block("p1", [["Kata tautan"]])
    ]);

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await page.locator("#edit-title-field").fill("Judul baru");
    await selectLastWord(blocks(page).first(), "tautan");
    page.once("dialog", (dialog) => dialog.accept("ftp://example.com/a"));
    await page.locator(".pt-link").click();

    expect(await send(page, "PATCH", "#page-edit-submit")).toBe(400);
    const error = page.locator("#page-edit-error");
    await expect(error).toBeVisible();
    await expect(error).toContainText(/(Block|Blok) 1/);
    await expect(error).toContainText(/link address|alamat tautan/);
    await expect(error).not.toContainText("bodyPortableText");
    await expect(page.locator("#edit-title-field")).toHaveValue("Judul baru");
    await expect(blocks(page).first()).toHaveText("Kata tautan");
  });

  test("a body that cannot be converted shows a notice and stays untouched", async ({
    page
  }) => {
    const id = await createPage(page, "lama", []);
    const stored = [{ type: "heading", level: 7, text: "Subjudul lama" }];
    await api(page, "PATCH", `${PAGES}/${id}`, {
      contentJson: { blocks: stored }
    });

    await page.goto(`/admin/blog-pages?edit=${id}`);
    await expect(page.locator("#edit-body-unavailable")).toBeVisible();
    await expect(page.locator("#edit-body-editor")).toHaveCount(0);
    await page.locator("#edit-title-field").fill("Judul baru");

    const after = await save(page, id);
    expect(after.title).toBe("Judul baru");
    expect(after.contentJson.blocks).toEqual(stored);
  });

  test("the editor passes axe, shows its focus and fits every width", async ({
    page
  }) => {
    const id = await createPage(page, "tampilan", [
      block("t1", [["Judul bagian"]], { style: "h2" }),
      block("p1", [["Kata", "strong"], [" biasa"]])
    ]);
    await page.goto(`/admin/blog-pages?edit=${id}`);

    const { violations } = await new AxeBuilder({ page })
      .include("#page-edit-form")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      violations.map(({ id: rule, nodes }) => [rule, nodes.length])
    ).toEqual([]);

    await blocks(page).first().click();
    await expect(blocks(page).first()).not.toHaveCSS("outline-style", "none");

    for (const width of [320, 375, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      const { top, right, overflow } = await page
        .locator("#edit-body-editor")
        .evaluate((element) => ({
          top: element.getBoundingClientRect().top,
          right: element.getBoundingClientRect().right,
          overflow: element.scrollWidth - element.clientWidth
        }));
      expect(right, `right edge at ${width}px`).toBeLessThanOrEqual(width);
      expect(overflow, `overflow at ${width}px`).toBeLessThanOrEqual(0);
      const excerptEnds = await page
        .locator("#edit-excerpt")
        .evaluate((element) => element.getBoundingClientRect().bottom);
      expect(top, `own row at ${width}px`).toBeGreaterThanOrEqual(excerptEnds);
    }
  });
});
