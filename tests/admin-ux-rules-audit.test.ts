/**
 * Positive and negative fixtures for the static checks behind
 * `bun run admin:ux-rules:audit` (epic #1786). Each rule must FAIL on the
 * defect it exists for and PASS on the compliant shape, so a regression in the
 * scanner (a rule that silently stops finding anything) is caught.
 */
import { describe, expect, test } from "bun:test";

import { runAudit } from "../scripts/admin-ux-rules-audit";
import {
  GATED_RULES,
  checkButtonClasses,
  checkFormsInCards,
  checkFourStates,
  checkHints,
  checkLiteralColours,
  checkNoSelectMultiple,
  checkOnePrimary,
  checkReadOnlyVisible,
  checkRowDanger,
  checkScreen,
  checkSearchAndPaging,
  checkTableDataLabels,
  checkUniqueMenuLabels,
  RULES,
  scanTags
} from "../scripts/lib/admin-ux-rules";

const F = "src/pages/admin/x.astro";

describe("rule table", () => {
  test("lists exactly rules 1..14 once each", () => {
    expect(RULES.map((r) => r.rule)).toEqual(
      Array.from({ length: 14 }, (_, i) => i + 1)
    );
  });
  test("every manual rule says what a human checks", () => {
    for (const r of RULES.filter((r) => r.mode === "manual")) {
      expect(r.manual?.length).toBeGreaterThan(20);
    }
  });
});

describe("scanTags", () => {
  test("keeps a multi-line tag with braces and a '>' in an expression", () => {
    const tags = scanTags(
      '<button\n  class={a > b ? "btn" : "x"}\n  type="button"\n>Go</button>'
    );
    expect(tags[0]?.name).toBe("button");
    expect(tags[0]?.attrs).toContain('"btn"');
    expect(tags[1]?.closing).toBe(true);
  });
});

describe("rule 1 one primary", () => {
  test("fails on two primaries in one card", () => {
    const src = `<div class="card"><button class="btn-primary">A</button><button class="btn btn-primary">B</button></div>`;
    expect(checkOnePrimary(F, src)).toHaveLength(1);
  });
  test("passes on one primary per card", () => {
    const src = `<div class="card"><button class="btn-primary">A</button></div><div class="card"><button class="btn-primary">B</button></div>`;
    expect(checkOnePrimary(F, src)).toHaveLength(0);
  });
  test("fails when another button of the form stands before it", () => {
    const save = `<button class="btn btn-primary">Save</button>`;
    for (const src of [
      `<form><div><a class="btn btn-secondary" href="/x">Cancel</a>${save}</div></form>`,
      `<form><p>{isNew && (<button class="btn-inline">Clear</button>)}\n${save}</p></form>`,
      `<AdminFormCard><Fragment slot="actions"><button class="btn-ghost">Back</button>${save}</Fragment></AdminFormCard>`
    ]) {
      expect(checkOnePrimary(F, src)).toHaveLength(1);
    }
  });
  test("passes when it is the first button of its row, or stands in a dialog", () => {
    const save = `<button class="btn btn-primary">Save</button>`;
    const cancel = `<button class="btn btn-secondary">Cancel</button>`;
    for (const src of [
      `<form><div>${save}${cancel}</div></form>`,
      `<form><p>${cancel}</p><p>${save}</p></form>`,
      `<form><p><a href="/x">Help</a>${save}</p></form>`,
      `<section>${cancel}${save}</section>`,
      `<dialog><form method="dialog">${cancel}${save}</form></dialog>`
    ]) {
      expect(checkOnePrimary(F, src)).toHaveLength(0);
    }
  });
});

describe("rule 2 button classes", () => {
  test("fails on a bare button, also across lines", () => {
    expect(
      checkButtonClasses(F, '<button type="submit">Save</button>')
    ).toHaveLength(1);
    expect(
      checkButtonClasses(F, '<button\n type="submit"\n id="a">x</button>')[0]
        ?.line
    ).toBe(1);
  });
  test("passes on a classed or spread button", () => {
    expect(
      checkButtonClasses(F, '<button class="btn-ghost">x</button>')
    ).toHaveLength(0);
    expect(checkButtonClasses(F, "<button {...rest}>x</button>")).toHaveLength(
      0
    );
  });
  test("ignores a bare button inside the frontmatter or a script", () => {
    expect(
      checkButtonClasses(F, "---\nconst a = '<button>';\n---\n<p/>")
    ).toHaveLength(0);
  });
});

describe("rule 3 forms in a form card", () => {
  test("fails on a form with no card ancestor", () => {
    expect(
      checkFormsInCards(F, '<main><form action="/x"></form></main>')
    ).toHaveLength(1);
  });
  test("passes inside a card, AdminFormCard or a dialog; search forms exempt", () => {
    expect(
      checkFormsInCards(F, '<div class="admin-card"><form></form></div>')
    ).toHaveLength(0);
    expect(
      checkFormsInCards(F, "<AdminFormCard><form></form></AdminFormCard>")
    ).toHaveLength(0);
    expect(checkFormsInCards(F, "<dialog><form></form></dialog>")).toHaveLength(
      0
    );
    expect(checkFormsInCards(F, '<form method="get"></form>')).toHaveLength(0);
  });
});

describe("rule 4 no select multiple", () => {
  test("fails on a multi-line select multiple", () => {
    expect(
      checkNoSelectMultiple(F, '<select\n id="a"\n multiple\n></select>')
    ).toHaveLength(1);
  });
  test("ignores comments that mention it and plain selects", () => {
    expect(
      checkNoSelectMultiple(
        F,
        "// not a <select multiple>\n<select id='a'></select>"
      )
    ).toHaveLength(0);
  });
});

describe("rule 5 hints", () => {
  test("fails on a hint without an id and on an unreferenced hint", () => {
    expect(checkHints(F, '<p class="admin-field-hint">x</p>')).toHaveLength(1);
    expect(
      checkHints(F, '<p class="admin-field-hint" id="h">x</p>')
    ).toHaveLength(1);
  });
  test("passes when a field references the hint", () => {
    const src =
      '<input aria-describedby="h"/><p class="admin-field-hint" id="h">x</p>';
    expect(checkHints(F, src)).toHaveLength(0);
  });
  test("a conditional aria-describedby still wires the hint", () => {
    const src = [
      "<fieldset aria-describedby={",
      '  list.length === 0 ? "h" : undefined',
      "}>",
      '<p class="admin-field-hint" id="h">x</p>',
      "</fieldset>"
    ].join("\n");
    expect(checkHints(F, src)).toHaveLength(0);
    expect(
      checkHints(
        F,
        '<fieldset aria-describedby={ok ? "other" : undefined}></fieldset><p class="admin-field-hint" id="h">x</p>'
      )
    ).toHaveLength(1);
  });
  test("fails on page-description inside a form", () => {
    expect(
      checkHints(F, '<form><p class="page-description">x</p></form>')
    ).toHaveLength(1);
  });
});

describe("rule 6 search and paging", () => {
  test("fails on a bare table", () => {
    expect(checkSearchAndPaging(F, "<table></table>")).toHaveLength(2);
  });
  test("passes with the data-page primitives; no table, no finding", () => {
    expect(
      checkSearchAndPaging(F, "<DataListToolbar/><table></table><KeysetPager/>")
    ).toHaveLength(0);
    expect(checkSearchAndPaging(F, "<p>x</p>")).toHaveLength(0);
  });
});

describe("rule 7 four states", () => {
  test("fails naming each missing state", () => {
    const names = checkFourStates(F, "<table></table>").map((f) => f.message);
    expect(names.length).toBe(4);
  });
  test("passes when all four are present", () => {
    const src =
      '<table aria-busy="true"></table><DataEmptyState/><div role="alert"></div>';
    expect(checkFourStates(F, src)).toHaveLength(0);
  });
});

describe("rule 8 row danger", () => {
  test("fails on btn-danger inside a row, in a script template too", () => {
    expect(
      checkRowDanger(
        F,
        '<tr><td><button class="btn-danger">x</button></td></tr>'
      )
    ).toHaveLength(1);
    expect(
      checkRowDanger(F, 'const h = `<tr><td><button class="btn-danger">`;')
    ).toHaveLength(1);
  });
  test("passes outside a row", () => {
    expect(
      checkRowDanger(F, '<tr></tr><button class="btn-danger">x</button>')
    ).toHaveLength(0);
  });
});

describe("rule 10 read-only visible", () => {
  test("fails on a form with no permission-aware state", () => {
    expect(checkReadOnlyVisible(F, "<form></form>")).toHaveLength(1);
  });
  test("passes with a disabled fieldset", () => {
    expect(
      checkReadOnlyVisible(F, "<form><fieldset disabled></fieldset></form>")
    ).toHaveLength(0);
  });
});

describe("rule 12 data-label", () => {
  test("fails on cells without data-label", () => {
    expect(
      checkTableDataLabels(F, "<table><tr><td>a</td></tr></table>")
    ).toHaveLength(1);
  });
  test("passes with data-label", () => {
    expect(
      checkTableDataLabels(
        F,
        '<table><tr><td data-label="A">a</td></tr></table>'
      )
    ).toHaveLength(0);
  });
});

describe("rule 13 unique menu labels", () => {
  const e = (path: string, label: string) => ({ module: "m", path, label });
  test("fails when two paths share a label", () => {
    expect(
      checkUniqueMenuLabels([e("/a", "Users"), e("/b", "users")])
    ).toHaveLength(1);
  });
  test("passes for distinct labels or the same path twice", () => {
    expect(
      checkUniqueMenuLabels([e("/a", "A"), e("/b", "B"), e("/a", "A")])
    ).toHaveLength(0);
  });
});

describe("rule 14 tokens only", () => {
  test("fails on a literal colour in style", () => {
    expect(
      checkLiteralColours(F, "<style>\n.a { color: #ff0000; }\n</style>")
    ).toHaveLength(1);
    expect(
      checkLiteralColours(F, '<p style="background: rgb(1,2,3)">x</p>')
    ).toHaveLength(1);
  });
  test("passes on tokens, var fallbacks and comments", () => {
    expect(
      checkLiteralColours(
        F,
        "<style>.a { color: var(--c, #fff); } /* #000 */</style>"
      )
    ).toHaveLength(0);
  });
});

describe("checkScreen", () => {
  test("a compliant minimal screen has no findings", () => {
    const src = [
      '<div class="admin-card"><form>',
      "<fieldset disabled></fieldset>",
      '<button class="btn-primary" type="submit">Save</button>',
      "</form></div>"
    ].join("\n");
    expect(checkScreen(F, src)).toEqual([]);
  });
});

describe("gate: rules at zero cannot regress (issue #2121)", () => {
  test("the gated set is exactly the cleared small families", () => {
    expect([...GATED_RULES]).toEqual([1, 4, 5, 8, 12]);
  });
  test("every admin screen is clean for every gated rule", async () => {
    const { findings } = await runAudit();
    const gated = findings.filter((f) => GATED_RULES.includes(f.rule));
    expect(gated.map((f) => `${f.file}:${f.line} rule ${f.rule}`)).toEqual([]);
  });
  test("the check script fails on a gated violation and not on an ungated one", async () => {
    const gatedFinding = checkRowDanger(
      F,
      '<tr><td><button class="btn-danger">x</button></td></tr>'
    );
    expect(gatedFinding.every((f) => GATED_RULES.includes(f.rule))).toBe(true);
    expect(gatedFinding.length).toBeGreaterThan(0);
    const ungated = checkSearchAndPaging(F, "<table></table>");
    expect(ungated.length).toBeGreaterThan(0);
    expect(ungated.some((f) => GATED_RULES.includes(f.rule))).toBe(false);
  });
});
