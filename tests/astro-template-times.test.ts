/**
 * Issue #2261: no screen prints a time as `2026-12-23T03:41:44.498Z`.
 *
 * The scan of the whole tree is the guard; the cases above it pin what counts.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { findRawTimes } from "../scripts/lib/astro-template-times";

const fields = (source: string): string[] =>
  findRawTimes(source).map(({ field }) => field);

describe("a raw time", () => {
  test("is a field that is shown as it is", () => {
    for (const [markup, field] of [
      [`<td>{row.createdAt}</td>`, "createdAt"],
      [`<dd>{user?.lastLoginAt ?? "—"}</dd>`, "lastLoginAt"],
      [
        `<p>{isHeld ? \`until \${lease.leasedUntil}\` : "—"}</p>`,
        "leasedUntil"
      ],
      [
        `<p>{t("Observed {time}", { time: node.observed_at })}</p>`,
        "observed_at"
      ],
      [`<p set:text={" · " + event.eventTimestamp} />`, "eventTimestamp"],
      [`<p>{t("As of {time}", { time: scene.as_of })}</p>`, "as_of"],
      [`<p>{run.finishedAt.toISOString()}</p>`, "finishedAt"],
      [`<p>{new Date().toISOString()}</p>`, "toISOString()"],
      [`{rows.map((row) => (<b>{row.createdAt}</b>))}`, "createdAt"]
    ] as const) {
      expect(fields(markup)).toEqual([field]);
    }
  });

  test("is also one that a function of the page hands back", () => {
    for (const body of [
      `function show(value: string | null): string { return value ?? "—"; }`,
      `function show(value: Date | null) {
        if (value === null) return "—";
        return typeof value === "string" ? value : value.toISOString();
      }`,
      `const show = (value: string) => t("Observed {time}", { time: value });`,
      `const show = (value: string) => inner(value);
       const inner = (value: string) => value;`
    ]) {
      expect(
        fields(`---\n${body}\n---\n<td>{show(row.createdAt)}</td>`)
      ).toEqual(["createdAt"]);
    }
  });

  test("is one that a function of the page writes, whatever the field is called", () => {
    const page = `---
      function show(value: Date) { return value.toISOString(); }
      ---
      <td>{show(delegation.effective_from)}</td>`;

    expect(fields(page)).toEqual(["toISOString()"]);
  });
});

describe("what is not a raw time", () => {
  test("a time that is formatted, cut or only asked about", () => {
    for (const markup of [
      `<td>{formatDateTime(locale, row.createdAt, "UTC")}</td>`,
      `<td>{row.createdAt.toISOString().replace("T", " ").slice(0, 16)}</td>`,
      `<time datetime={row.createdAt}><AdminTime value={row.createdAt} /></time>`,
      `<td>{row.resolvedAt ? t("Resolved") : t("Open")}</td>`,
      `<td>{row.resolvedAt && t("Resolved")}</td>`,
      `<td>{row.attempts}</td>`
    ]) {
      expect(fields(markup)).toEqual([]);
    }
  });

  test("a time that a function of the page formats", () => {
    for (const body of [
      `const show = (value: string) => value.replace("T", " ").slice(0, 16);`,
      `const show = (value: string) => formatDateTime(locale, value, "UTC");`,
      `const show = (value: string) => (value ? t("Yes") : t("No"));`,
      `const show = (value: string) => show(value);`
    ]) {
      expect(
        fields(`---\n${body}\n---\n<td>{show(row.createdAt)}</td>`)
      ).toEqual([]);
    }
  });
});

test("no template of this repository prints one", () => {
  const found = [...new Bun.Glob("src/**/*.astro").scanSync()]
    .sort()
    .flatMap((file) =>
      findRawTimes(readFileSync(file, "utf8")).map(
        ({ line, field }) => `${file}:${line} ${field}`
      )
    );

  // Found one? Write it with `<AdminTime value={…} />`.
  expect(found).toEqual([]);
});
