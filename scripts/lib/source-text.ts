/**
 * Reading a source file as TEXT, with the prose taken out — finding D2 of the
 * 17 August 2026 audit round.
 *
 * ## Why this is a shared module now
 *
 * Eight files carried their own `stripComments`, and the version most of them
 * carried was this one:
 *
 * ```ts
 * source
 *   .replace(/\/\*[\s\S]*?\*\//g, "")
 *   .split("\n")
 *   .filter((line) => !/^\s*(?:\/\/|\*)/.test(line))
 *   .join("\n");
 * ```
 *
 * The block-comment regex runs over the WHOLE file before anything knows about
 * strings, so a `/*` inside a string literal opens a comment that is closed by
 * the next `*\/` anywhere in the file — and everything between them is deleted.
 * A route glob is enough to trigger it:
 *
 * ```ts
 * const PARTNER_GLOB = "/api/v1/partner/**";
 *
 * await tx`INSERT INTO awcms_tenant_users (tenant_id) VALUES (${t})`;
 *
 * /** A docblock whose closing marker ends the accidental comment. *\/
 * ```
 *
 * Run through the naive stripper, that `INSERT INTO` **is gone**. Every gate
 * built on it — `modules:table-writes:check`, `access:chokepoint:check`,
 * `config:env:coverage:check`, `identity:principal-access:check`,
 * `access:grant-readers:check` — was scanning less than it claimed, silently,
 * on any file shaped like that.
 *
 * No gate signal differed on the day this was found. That is the point: it is a
 * fail-open that grows with every new docblock and every new glob constant, and
 * it reports nothing when it grows.
 *
 * ## What replaced it
 *
 * The scanner below, previously local to `i18n-catalog-check.ts`, which tracks
 * string state and therefore cannot be opened by a `/*` that is inside quotes.
 * It also blanks trailing `// …` comments, which the naive version deliberately
 * left alone — the naive one could not tell a trailing comment from the `//` in
 * `"https://…"`, so leaving them was the safer of two wrong answers. This one
 * can tell, so it does not have to choose.
 *
 * `tests/source-text-stripping.test.ts` holds both properties against a naive
 * oracle, including the case above.
 */

/** Stripped texts of the evaluation in progress; null outside one. */
let remembered: Map<string, string> | null = null;

/**
 * Runs `evaluate` with every text that {@link stripComments} returns kept until
 * it ends, so a rule set that asks for the same file again does not scan it
 * again. `sensitive-reads:check` asked about ten times for each file.
 *
 * The memory is keyed by the whole source text, so it cannot change a result.
 * It belongs to the outermost call and is dropped when that call returns or
 * throws, because it holds a second copy of every source.
 */
export function withRememberedSources<Result>(evaluate: () => Result): Result {
  if (remembered) return evaluate();

  remembered = new Map();

  try {
    return evaluate();
  } finally {
    remembered = null;
  }
}

/** How many sources are remembered now; 0 outside an evaluation. For tests. */
export function rememberedSourceCount(): number {
  return remembered?.size ?? 0;
}

export function stripComments(source: string): string {
  const known = remembered?.get(source);

  if (known !== undefined) return known;

  const stripped = blankComments(source);
  remembered?.set(source, stripped);

  return stripped;
}

function blankComments(source: string): string {
  const out = source.split("");
  let index = 0;

  const blank = (from: number, to: number): void => {
    for (let i = from; i < to && i < out.length; i += 1) {
      // Keep newlines: line numbers and the `[^"\\\n]` guards in LITERAL both
      // depend on line structure surviving.
      if (out[i] !== "\n") out[i] = " ";
    }
  };

  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];

    // String literals — skipped whole, so their contents are never treated as
    // comment starts and never blanked.
    if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      index += 1;

      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2;
          continue;
        }
        if (source[index] === quote) {
          index += 1;
          break;
        }
        index += 1;
      }

      continue;
    }

    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
      continue;
    }

    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
      continue;
    }

    index += 1;
  }

  return out.join("");
}

/** One string or template literal of a comment-free source. */
export type StringLiteral = {
  /** The value, with escapes decoded and every `${…}` of a template as `{}`. */
  text: string;
  /** The code just before the opening quote: what the string is used for. */
  before: string;
};

/** How much code before a literal is kept: one call with its first arguments. */
const BEFORE_LENGTH = 80;

/** `\uXXXX`, `\u{X}` and `\xXX`, read from just after the backslash. */
const CODE_POINT_ESCAPE =
  /^(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/i;

/** The escapes that do not simply stand for the character after them. */
const WHITESPACE_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t"
};

/** What may stand before a `/` that opens a regular expression. */
const BEFORE_REGEX =
  /(?:^|[(,=:[!&|?{};+\-*%~^<>]|\b(?:return|typeof|case|of|in))\s*$/;

/**
 * Every string and template literal of `code`, in the order they close.
 *
 * `code` has to be free of comments (see {@link stripComments}). Two things are
 * read rather than guessed, because both occur in the admin scripts and either
 * one would shift every quote after it: a literal inside the `${…}` of a
 * template is returned as a literal of its own, and a quote inside a regular
 * expression (`/["',]/`) does not open a string.
 */
export function stringLiterals(code: string): StringLiteral[] {
  const found: StringLiteral[] = [];
  let index = 0;

  const add = (start: number, text: string): void => {
    found.push({
      text,
      before: code.slice(Math.max(0, start - BEFORE_LENGTH), start)
    });
  };

  const readQuoted = (quote: string): void => {
    const start = index;
    let text = "";
    index += 1;

    while (index < code.length && code[index] !== quote) {
      if (code[index] === "\\") {
        index += 1;
        const point = CODE_POINT_ESCAPE.exec(code.slice(index, index + 10));

        if (point) {
          text += String.fromCodePoint(
            Number.parseInt(point[1] ?? point[2] ?? point[3]!, 16)
          );
          index += point[0].length;
        } else {
          const char = code[index] ?? "";
          text += WHITESPACE_ESCAPES[char] ?? char;
          index += 1;
        }
      } else if (
        quote === "`" &&
        code[index] === "$" &&
        code[index + 1] === "{"
      ) {
        index += 2;
        readCode(true);
        text += "{}";
        index += 1;
      } else {
        text += code[index];
        index += 1;
      }
    }

    index += 1;
    add(start, text);
  };

  const skipRegex = (): void => {
    let inClass = false;
    index += 1;

    // A regular expression cannot span lines, so a line end also stops a `/`
    // that turned out to be a division.
    while (index < code.length && code[index] !== "\n") {
      const char = code[index];

      if (char === "\\") index += 1;
      else if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      else if (char === "/" && !inClass) break;

      index += 1;
    }

    index += 1;
  };

  // Reads to the end, or up to the `}` that closes the template value it is in.
  const readCode = (inTemplate: boolean): void => {
    let depth = 0;

    while (index < code.length) {
      const char = code[index]!;

      if (inTemplate && char === "}" && depth === 0) return;
      if (char === "{") depth += 1;
      if (char === "}") depth -= 1;

      if (char === '"' || char === "'" || char === "`") {
        readQuoted(char);
      } else if (
        char === "/" &&
        BEFORE_REGEX.test(code.slice(Math.max(0, index - 20), index))
      ) {
        skipRegex();
      } else {
        index += 1;
      }
    }
  };

  readCode(false);

  return found;
}
