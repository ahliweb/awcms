/**
 * Issue #2245: no word touches the link, the code or the sentence next to it.
 * Issue #2268: no button touches the button next to it.
 * Issue #2252: no badge touches what stands next to it.
 *
 * The scans of the whole tree are the guard; the cases above them pin what
 * counts.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import {
  badgeRows,
  findTouchingBadges,
  findTouchingButtons,
  findTouchingWords,
  spacedClasses
} from "../scripts/lib/astro-template-spacing";

const texts = (source: string): string[] =>
  findTouchingWords(source).map(({ text }) => text);

describe("a line break between a text and an inline element", () => {
  test("is dropped by the build, so the two words touch", () => {
    expect(
      texts(`<p>
        {t("They live on")}
        <a href="/x">{t("the dashboard")}</a>
      </p>`)
    ).toEqual(["They live on<a>"]);
    expect(
      texts(`<p>
        <code>src/lib/</code>
        {t("is where it lives.")}
      </p>`)
    ).toEqual(["</code>is where it lives."]);
    expect(
      texts(`<p>
        Written without a translation
        <strong>here</strong>
        and there.
      </p>`)
    ).toEqual(["Written without a translation<strong>", "</strong>and there."]);
  });

  test("is found in every kind of text, with the line it stands on", () => {
    const source = `<Fragment slot="hint">
      {tx("menu", "Current mode")}
      <strong>{mode}</strong>
      {tn("one", "%d many", count)}
      <em>x</em>
      {"literal"}
      <kbd>y</kbd>
      {\`\${count} left\`}
    </Fragment>`;

    expect(findTouchingWords(source)).toEqual([
      { line: 3, text: "Current mode<strong>" },
      { line: 4, text: "</strong>one" },
      { line: 5, text: "one<em>" },
      { line: 6, text: "</em>literal" },
      { line: 7, text: "literal<kbd>" },
      { line: 8, text: "</kbd>{} left" }
    ]);
  });
});

describe("a line break between two texts", () => {
  test("is dropped as well, so the two sentences touch", () => {
    expect(
      texts(`<p>
        {t("It runs in {image}.", { image })}
        {t("Then set the variables.")}
      </p>`)
    ).toEqual(["It runs in {image}.Then set the variables."]);
  });

  test("says nothing about a value that only the page knows", () => {
    expect(
      texts(`<option>
        {account.name}
        {account.isActive ? "" : \` (\${t("inactive")})\`}
      </option>`)
    ).toEqual([]);
  });
});

describe("a space on one line, directly inside a component", () => {
  test("is dropped after an expression, so the two words touch", () => {
    expect(
      texts(`<Fragment slot="page-description">
        {t("Categories and tags for")} <a href="/x">{t("blog posts")}</a>
      </Fragment>`)
    ).toEqual(["Categories and tags for<a>"]);
    expect(
      texts(
        `<AdminFormCard>{t("One.")} {t("Two.")}{/* why */} {t("Three.")}</AdminFormCard>`
      )
    ).toEqual(["One.Two.", "Two.Three."]);
  });

  test("survives after an element, and in an element or a `<>` of its own", () => {
    expect(
      texts(`<AdminFormCard>
        <code>x</code> {t("runs")}
        <p>{t("They live on")} <a href="/x">x</a></p>
        <>{t("They live on")} <a href="/x">x</a></>
      </AdminFormCard>`)
    ).toEqual([]);
  });
});

describe("a line break beside a part of a cell", () => {
  test("is dropped too, whatever the value is", () => {
    expect(
      texts(`<td>
        {policy.code}
        <span class="cell-secondary">{policy.description}</span>
      </td>`)
    ).toEqual(["{}<span>"]);
    expect(
      texts(`<td>
        <code>{entry.path}</code>
        <span class="admin-muted">{entry.label}</span>
      </td>`)
    ).toEqual(["</code><span>"]);
  });

  test("is dropped before a link in the cell", () => {
    expect(
      texts(`<td>
        <span class="cell-muted">{task.id}</span>
        <a class="quick-link" href={href}>{t("History")}</a>
      </td>`)
    ).toEqual(["</span><a>"]);
  });

  test("counts when only a condition shows the part", () => {
    expect(
      texts(`<td>
        <span class="cell-muted">{item.deletedAt}</span>
        {item.reason && <span class="cell-muted">{item.reason}</span>}
        {item.note ? t("noted") : ""}
      </td>`)
    ).toEqual(["</span><span>", "</span>noted"]);
  });

  test("does not count when the part brings its own space", () => {
    expect(
      texts(`<td>
        <span class="cell-code">{task.key}</span>
        <span class="cell-muted"> · {task.name}</span>
        <span class="cell-muted">
          {" "}
          · {task.owner}
        </span>
        <span class="cell-muted" set:text={\` · \${task.note}\`} />
        {task.due && \` · \${task.due}\`}
      </td>`)
    ).toEqual([]);
  });
});

describe("what is not a touching word", () => {
  test("a space that survives: written, on the same line, or in the text", () => {
    expect(
      texts(`<p>
        {t("They live on")}{" "}
        <a href="/x">x</a>
        {" "}
        {t("today")} <code>y</code>
        {" — and more"}
        <b>z</b>
        {t(" ends with one ")}
        <i>w</i>
      </p>`)
    ).toEqual([" — and more<b>"]);
  });

  test("punctuation that belongs to the word beside it", () => {
    expect(
      texts(`<p>
        <code>x</code>
        {t(", then the rest (")}
        <code>y</code>
        {t(") and on")}
      </p>`)
    ).toEqual([]);
  });

  test("a comment between the two changes nothing", () => {
    expect(
      texts(`<p>
        {t("Read")}
        {/* why */}
        <a href="/x">x</a> {/* a space stands before this one */}
        {t("first")}
      </p>`)
    ).toEqual(["Read<a>"]);
  });

  test("an element whose distance is the job of the stylesheet", () => {
    expect(
      texts(`<div>
        <span class="admin-status-pill-dot" />
        {t("Open")}
        <span class="count-pill">{count}</span>
        <button type="button">{t("Close")}</button>
        <a class="btn btn-secondary" href="/x">{t("Cancel")}</a>
        <p>{t("A paragraph")}</p>
      </div>`)
    ).toEqual([]);
    expect(
      texts(`<li>
        <span class="cell-code">{event.id}</span>
        <span class="cell-muted">{event.type}</span>
      </li>`)
    ).toEqual([]);
  });

  test("a value that belongs to the text before it", () => {
    expect(
      texts(`<dd>
        {minutesToClock(start)}-
        {minutesToClock(end)}
      </dd>`)
    ).toEqual([]);
  });
});

describe("two buttons", () => {
  const spaced = spacedClasses(`
    .row, .card .group { display: flex; gap: 4px; }
    .flex { display: flex; }
    /* .planned { display: flex; gap: 4px; } */
  `);
  const pairs = (source: string): string[] =>
    findTouchingButtons(source, spaced).map(({ text }) => text);

  test("touch when no class around them sets a distance", () => {
    for (const open of ["div", 'div class="flex"', 'p class="planned"']) {
      for (const space of ["", '{" "}']) {
        expect(
          pairs(`<${open}>
            <button type="submit">{t("Create lead")}</button>${space}
            <a class="btn btn-secondary" href="/x">{t("Cancel")}</a>
          </${open.split(" ")[0]}>`)
        ).toEqual(["Create lead | Cancel"]);
      }
    }
  });

  test("touch when a condition or a fragment stands between them", () => {
    expect(
      pairs(`<td>
        {canReveal && (<button>{t("Reveal")}</button>)}
        {/* why */}
        {canRemove && (<button><Icon name="bin" /></button>)}
        <Fragment>
          <button>{t("Copy")}</button>
          <button>{t("Move")}</button>
        </Fragment>
      </td>`)
    ).toEqual(["Reveal | {}", "{} | Copy", "Copy | Move"]);
  });

  test("do not touch where a class or another element keeps them apart", () => {
    const [one, two] = ["<button>A</button>", "<button>B</button>"];

    for (const row of [
      `<div class="wide row">${one}${two}</div>`,
      `<td class="group"><Fragment>${one}${two}</Fragment></td>`,
      `<p>${one}<input />${two}</p>`,
      `<p>{isOpen ? (${one}) : (${two})}</p>`,
      `<p><a href="/x">x</a>${two}</p>`,
      `<div class:list={["row", { wide }]}>${one}${two}</div>`,
      `<RowActions>${one}${two}</RowActions>`,
      `<Card><Fragment slot="actions">${one}${two}</Fragment></Card>`
    ]) {
      expect(pairs(row)).toEqual([]);
    }
  });
});

describe("a badge", () => {
  const badge = `<span class="admin-status-pill">{t("Open")}</span>`;
  const spaced = spacedClasses(`
    .row { display: flex; gap: 8px; }
    .log li { display: flex; gap: 8px; }
  `);
  const rows = badgeRows(`
    :is(td, .label)
      > :is(.admin-status-pill:not(:last-child), :has(+ .admin-status-pill)) {
      margin-inline-end: 8px;
    }
  `);
  const pairs = (source: string): string[] =>
    findTouchingBadges(source, spaced, rows).map(({ text }) => text);

  test("touches whatever stands before or after it", () => {
    for (const [beside, text] of [
      ["<code>{key}</code>", "{}"],
      ['<span class="own">{key}</span>', "<span>"],
      ['<button>{t("Switch on")}</button>', "Switch on"],
      ['{t("since")}', "since"],
      ["{name}", "{}"],
      [badge, "badge"]
    ]) {
      expect(pairs(`<p>${badge}\n${beside}</p>`)).toEqual([`badge | ${text}`]);
      expect(pairs(`<p>${beside}\n${badge}</p>`)).toEqual([`${text} | badge`]);
    }
  });

  test("is kept apart by a space, by a class, or by its margin", () => {
    for (const row of [
      `<p>${badge}{" "}\n<code>x</code></p>`,
      `<p>${badge}\n<span class="cell-muted">{" "}{t("since")}</span></p>`,
      `<p class="row">${badge}\n{t("since")}</p>`,
      `<ol class="log">{items.map(() => <li>${badge}\n{name}</li>)}</ol>`,
      `<td>${badge}\n<code>x</code></td>`,
      `<div class="wide label"><code>x</code>\n${badge}</div>`
    ]) {
      expect(pairs(row)).toEqual([]);
    }
  });

  test("has a margin that a text of its own does not get", () => {
    expect(pairs(`<td>{name}\n${badge}</td>`)).toEqual(["{} | badge"]);
    expect(pairs(`<ol><li>${badge}\n<code>x</code></li></ol>`)).toEqual([
      "badge | x"
    ]);
  });
});

describe("no template of this repository", () => {
  const templates = [...new Bun.Glob("src/**/*.astro").scanSync()]
    .sort()
    .map((file) => ({ file, source: readFileSync(file, "utf8") }));
  const styles = [...new Bun.Glob("src/styles/*.css").scanSync()]
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  const shared = spacedClasses(styles);
  const spacedIn = (source: string): Set<string> =>
    new Set([...shared, ...spacedClasses(source)]);

  test("has words that touch", () => {
    // Found one? End the line before it with {" "}. Directly inside a component,
    // where Prettier folds that into a space that is dropped: {t("…") + " "}.
    expect(
      templates.flatMap(({ file, source }) =>
        findTouchingWords(source).map(
          ({ line, text }) => `${file}:${line} ${text}`
        )
      )
    ).toEqual([]);
  });

  test("has buttons that touch", () => {
    // Found one? Put the buttons of a form in `admin-form-actions` and those of
    // a table row in `row-actions`.
    expect(
      templates.flatMap(({ file, source }) =>
        findTouchingButtons(source, spacedIn(source)).map(
          ({ line, text }) => `${file}:${line} ${text}`
        )
      )
    ).toEqual([]);
  });

  test("has badges that touch", () => {
    // Found one? Put the two in a row with a `gap`. A text beside a badge needs
    // a space instead: {" "}.
    const rows = badgeRows(styles);

    expect(
      templates
        .filter(({ source }) => source.includes("admin-status-pill"))
        .flatMap(({ file, source }) =>
          findTouchingBadges(source, spacedIn(source), rows).map(
            ({ line, text }) => `${file}:${line} ${text}`
          )
        )
    ).toEqual([]);
  });
});
