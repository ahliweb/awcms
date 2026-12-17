/**
 * ADR-0193 section 7 (migration step 2): the reason rules and the opt-out
 * ledger for `rateLimit` declarations in route code.
 *
 * `rateLimit` is a RESERVED key under ADR-0193: an unrelated settings object
 * must use another name, or the gate reports it as unparseable. A file is lexed
 * only when its text mentions `rateLimit`, `optOut` or `TenantRoute`.
 *
 * The gate detects the TOKEN, not the shape: any `rateLimit` property key (bare,
 * quoted or shorthand) must be exactly `rateLimit: { ... }` with a body this
 * parser understands, otherwise it is recorded as `unparseable` and fails. A
 * spread inside the config object of a `define*TenantRoute(...)` call fails for
 * the same reason (it could smuggle a `rateLimit` in). A small lexer skips
 * comments, strings and template literals, so neither a commented-out
 * declaration nor a multi-line template can hide or fake one.
 */

export const MIN_RATE_LIMIT_REASON_LENGTH = 40;

/** Words that mark a deferral or a non-answer, not a reason. */
const RATE_LIMIT_REASON_PLACEHOLDER =
  /\b(todo|tbd|fixme|xxx|temporary|temporarily|legacy|later|for now|placeholder|n\/a)\b/i;

export type Token =
  | { type: "ident"; value: string }
  | { type: "string"; value: string | undefined }
  | { type: "punct"; value: string };

export type Positioned = Token & { index: number };

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;

function decodeEscapes(raw: string): string {
  let out = "";

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;

    if (ch !== "\\") {
      out += ch;
      continue;
    }

    const next = raw[i + 1] ?? "";
    i += 1;

    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else if (next === "0") out += "\0";
    else if (next === "\n") continue;
    else if (next === "x") {
      out += String.fromCharCode(
        Number.parseInt(raw.slice(i + 1, i + 3), 16) || 0
      );
      i += 2;
    } else if (next === "u" && raw[i + 1] === "{") {
      const end = raw.indexOf("}", i);

      out += String.fromCodePoint(
        Number.parseInt(raw.slice(i + 2, end), 16) || 0
      );
      i = end;
    } else if (next === "u") {
      out += String.fromCharCode(
        Number.parseInt(raw.slice(i + 1, i + 5), 16) || 0
      );
      i += 4;
    } else out += next;
  }

  return out;
}

const REGEX_AFTER_KEYWORD =
  /^(?:return|typeof|case|in|of|delete|void|throw|else|do|yield|await|instanceof|new)$/;

/** Whether a `/` after `previous` starts a regular expression rather than a division. */
function regexAllowedAfter(previous: Token | undefined): boolean {
  if (!previous) return true;
  if (previous.type === "string") return false;
  if (previous.type === "ident")
    return REGEX_AFTER_KEYWORD.test(previous.value);

  return !/^[)\]}]$|^regex$/.test(previous.value);
}

/** Lex into tokens; returns `undefined` when the text cannot be lexed safely. */
export function lex(source: string): Positioned[] | undefined {
  const tokens: Positioned[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;

    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);

      if (end === -1) return undefined;
      i = end + 2;
    } else if (ch === "/" && regexAllowedAfter(tokens[tokens.length - 1])) {
      // A regular expression literal: its quotes must not start a string.
      i += 1;

      let inClass = false;

      while (i < source.length && (inClass || source[i] !== "/")) {
        if (source[i] === "\n") return undefined;
        if (source[i] === "\\") i += 1;
        else if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        i += 1;
      }

      if (i >= source.length) return undefined;
      i += 1;

      while (i < source.length && IDENT_PART.test(source[i]!)) i += 1;
      tokens.push({ type: "punct", value: "regex", index: i });
    } else if (ch === '"' || ch === "'") {
      const start = i;

      i += 1;

      while (i < source.length && source[i] !== ch) {
        if (source[i] === "\n") return undefined;
        if (source[i] === "\\") i += 1;
        i += 1;
      }

      if (i >= source.length) return undefined;
      tokens.push({
        type: "string",
        value: decodeEscapes(source.slice(start + 1, i)),
        index: start
      });
      i += 1;
    } else if (ch === "`") {
      const start = i;
      let interpolated = false;

      i += 1;

      while (i < source.length && source[i] !== "`") {
        if (source[i] === "\\") i += 1;
        else if (source[i] === "$" && source[i + 1] === "{") {
          interpolated = true;

          // Skip the expression, which may contain nested strings/templates.
          let depth = 0;

          for (; i < source.length; i += 1) {
            if (source[i] === "{") depth += 1;
            if (source[i] === "}") {
              depth -= 1;
              if (depth === 0) break;
            }
          }
        }
        i += 1;
      }

      if (i >= source.length) return undefined;
      tokens.push({
        type: "string",
        value: interpolated
          ? undefined
          : decodeEscapes(source.slice(start + 1, i)),
        index: start
      });
      i += 1;
    } else if (/[0-9]/.test(ch)) {
      // A number is an operand: a following `/` is a division.
      const start = i;

      while (i < source.length && /[0-9A-Za-z_.]/.test(source[i]!)) i += 1;
      tokens.push({
        type: "ident",
        value: source.slice(start, i),
        index: start
      });
    } else if (IDENT_START.test(ch)) {
      const start = i;

      while (i < source.length && IDENT_PART.test(source[i]!)) i += 1;
      tokens.push({
        type: "ident",
        value: source.slice(start, i),
        index: start
      });
    } else if (ch === "." && source.startsWith("...", i)) {
      tokens.push({ type: "punct", value: "...", index: i });
      i += 3;
    } else {
      tokens.push({ type: "punct", value: ch, index: i });
      i += 1;
    }
  }

  return tokens;
}

export type RateLimitDeclaration = {
  file: string;
  /** `<file>#<exported handler name>`, the ledger key. */
  key: string;
  kind: "optOut" | "override";
  /** The decoded reason, or `undefined` when absent or not a plain string literal. */
  reason: string | undefined;
};

export type RateLimitExtraction = {
  declarations: RateLimitDeclaration[];
  /** Constructs the gate cannot read, which fail closed. */
  unparseable: string[];
};

export const keyName = (token: Token | undefined): string | undefined =>
  token?.type === "ident" || token?.type === "string"
    ? (token.value ?? undefined)
    : undefined;

export const isPunct = (token: Token | undefined, value: string): boolean =>
  token?.type === "punct" && token.value === value;

/** Index of the token closing the brace group opened at `open`. */
export function matchBrace(tokens: Positioned[], open: number): number {
  let depth = 0;

  for (let i = open; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], "{")) depth += 1;
    if (isPunct(tokens[i], "}")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }

  return -1;
}

/** Top-level `key: value` entries of the object whose braces are `open`..`close`. */
export function objectEntries(
  tokens: Positioned[],
  open: number,
  close: number
): { key: string; shorthand: boolean; valueAt: number }[] | undefined {
  const entries: { key: string; shorthand: boolean; valueAt: number }[] = [];
  let depth = 0;

  for (let i = open + 1; i < close; i += 1) {
    const token = tokens[i]!;

    if (isPunct(token, "{") || isPunct(token, "(") || isPunct(token, "[")) {
      depth += 1;
      continue;
    }

    if (isPunct(token, "}") || isPunct(token, ")") || isPunct(token, "]")) {
      depth -= 1;
      continue;
    }

    if (depth !== 0) continue;

    if (isPunct(token, "...")) return undefined;

    const previous = tokens[i - 1];
    const next = tokens[i + 1];
    const name = keyName(token);

    if (
      name !== undefined &&
      (isPunct(previous, "{") || isPunct(previous, ",")) &&
      (isPunct(next, ":") || isPunct(next, ",") || isPunct(next, "}"))
    ) {
      entries.push({
        key: name,
        shorthand: !isPunct(next, ":"),
        valueAt: i + 2
      });
    }
  }

  return entries;
}

/** The literal reason at `valueAt`, requiring the chain to end at `,` or `}`. */
export function readReason(
  tokens: Positioned[],
  valueAt: number
): string | undefined {
  let reason = "";
  let i = valueAt;

  for (;;) {
    const token = tokens[i];

    if (token?.type !== "string" || token.value === undefined) {
      return undefined;
    }

    reason += token.value;
    i += 1;

    if (isPunct(tokens[i], "+")) {
      i += 1;
      continue;
    }

    return isPunct(tokens[i], ",") || isPunct(tokens[i], "}")
      ? reason
      : undefined;
  }
}

/** Every `rateLimit` declaration in one source file, failing closed on anything unreadable. */
export function extractRateLimitDeclarations(
  file: string,
  content: string
): RateLimitExtraction {
  const declarations: RateLimitDeclaration[] = [];
  const unparseable: string[] = [];

  if (!/rateLimit|optOut|TenantRoute/.test(content)) {
    return { declarations, unparseable };
  }

  const tokens = lex(content);

  if (!tokens) {
    return {
      declarations,
      unparseable: [
        `${file} — the file could not be tokenized (unterminated string or comment, or an unsupported literal)`
      ]
    };
  }

  const handlerAt = (index: number): string => {
    for (let i = index - 1; i >= 1; i -= 1) {
      const token = tokens[i]!;

      if (
        token.type === "ident" &&
        (token.value === "const" || token.value === "function") &&
        tokens[i - 1]?.type === "ident" &&
        (tokens[i - 1] as { value: string }).value === "export"
      ) {
        return keyName(tokens[i + 1]) ?? "?";
      }
    }

    return "?";
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;

    // A spread in the config object of a route factory call can carry a
    // `rateLimit` the lexer would never see.
    if (
      token.type === "ident" &&
      /^define(?:SelfService|ClientCredential)?TenantRoute$/.test(token.value)
    ) {
      let paren = i + 1;

      while (
        paren < tokens.length &&
        paren < i + 40 &&
        !isPunct(tokens[paren], "(")
      ) {
        paren += 1;
      }

      if (isPunct(tokens[paren], "(") && isPunct(tokens[paren + 1], "{")) {
        const close = matchBrace(tokens, paren + 1);

        if (close === -1 || !objectEntries(tokens, paren + 1, close)) {
          unparseable.push(
            `${file}#${handlerAt(i)} — ${token.value}(...) config has a spread or an unbalanced body; a spread could carry an unreviewed rateLimit`
          );
        }
      }

      continue;
    }

    if (keyName(token) !== "rateLimit") continue;

    const previous = tokens[i - 1];
    const next = tokens[i + 1];

    // `rateLimit` is a reserved key (ADR-0193). A member assignment
    // (`x.rateLimit = ...`) or a quoted/computed use (`x["rateLimit"]`,
    // `{ ["rateLimit"]: ... }`) writes a limiter the declaration rules never
    // see, so it fails closed. Reads (`x.rateLimit`), optional type members
    // (`rateLimit?: T`) and local variables are not declarations.
    if (
      token.type === "ident" &&
      isPunct(previous, ".") &&
      isPunct(next, "=") &&
      !isPunct(tokens[i + 2], "=")
    ) {
      unparseable.push(
        `${file}#${handlerAt(i)} — "rateLimit" is assigned as a member; declare it as rateLimit: { ... } in the route config`
      );
      continue;
    }

    if (
      token.type === "string" &&
      !(
        (isPunct(previous, "{") || isPunct(previous, ",")) &&
        isPunct(next, ":") &&
        isPunct(tokens[i + 2], "{")
      )
    ) {
      unparseable.push(
        `${file}#${handlerAt(i)} — "rateLimit" is used as a quoted or computed key; write it as a bare rateLimit: { ... } property`
      );
      continue;
    }

    // A property key: `{ rateLimit` or `, rateLimit`. Locals, members and
    // imports are not declarations.
    if (!(isPunct(previous, "{") || isPunct(previous, ","))) continue;
    if (!(isPunct(next, ":") || isPunct(next, ",") || isPunct(next, "}"))) {
      continue;
    }

    const where = `${file}#${handlerAt(i)}`;

    if (!isPunct(next, ":") || !isPunct(tokens[i + 2], "{")) {
      unparseable.push(
        `${where} — "rateLimit" is a reserved key (ADR-0193) and must be written exactly as rateLimit: { ... } (no identifier, shorthand, ternary or call); an unrelated object must use another name`
      );
      continue;
    }

    const close = matchBrace(tokens, i + 2);
    const entries =
      close === -1 ? undefined : objectEntries(tokens, i + 2, close);

    if (close === -1 || !entries) {
      unparseable.push(
        `${where} — the rateLimit body is unbalanced or uses a spread`
      );
      continue;
    }

    const optOut = entries.find((entry) => entry.key === "optOut");
    const max = entries.find((entry) => entry.key === "max");

    if (!optOut && !max) continue;

    const reasonEntry =
      optOut ?? entries.find((entry) => entry.key === "reason");
    const reason =
      reasonEntry && !reasonEntry.shorthand
        ? readReason(tokens, reasonEntry.valueAt)
        : undefined;

    declarations.push({
      file,
      key: where,
      kind: optOut ? "optOut" : "override",
      reason
    });
  }

  return { declarations, unparseable };
}

/** Why `reason` is not an acceptable reason, or `undefined` when it is. */
export function rateLimitReasonProblem(
  reason: string | undefined
): string | undefined {
  if (reason === undefined || reason.trim() === "") {
    return "no reason as a plain string literal (missing, empty, or not a literal)";
  }

  if (reason.trim().length < MIN_RATE_LIMIT_REASON_LENGTH) {
    return `the reason is shorter than ${MIN_RATE_LIMIT_REASON_LENGTH} characters`;
  }

  const placeholder = RATE_LIMIT_REASON_PLACEHOLDER.exec(reason);

  if (placeholder) {
    return `the reason contains the deferral word "${placeholder[1]}"; a deferral belongs in the ADR-0193 migration table with an issue number`;
  }

  return undefined;
}

export type RateLimitLedgerResult = {
  /** Declarations whose reason is missing, too short, or a placeholder. */
  badReason: { key: string; problem: string }[];
  /** Declarations that are not in the ledger. */
  unlisted: string[];
  /** Ledger entries with no matching declaration, a different kind, or a different reason. */
  stale: string[];
  /** Constructs the gate cannot read. */
  unparseable: string[];
  /** Two declarations sharing one ledger key. */
  duplicate: string[];
};

/** Pure over already-read contents, so every failure direction is unit-testable. */
export function evaluateRateLimitLedger(
  files: readonly { path: string; content: string }[],
  ledger: Readonly<Record<string, { kind: string; reason: string }>>
): RateLimitLedgerResult {
  const declarations: RateLimitDeclaration[] = [];
  const unparseable: string[] = [];

  for (const file of files) {
    const extraction = extractRateLimitDeclarations(file.path, file.content);

    declarations.push(...extraction.declarations);
    unparseable.push(...extraction.unparseable);
  }

  const byKey = new Map<string, RateLimitDeclaration>();
  const duplicate: string[] = [];
  const badReason: RateLimitLedgerResult["badReason"] = [];
  const unlisted: string[] = [];

  for (const declaration of declarations) {
    if (byKey.has(declaration.key)) duplicate.push(declaration.key);
    byKey.set(declaration.key, declaration);

    const problem = rateLimitReasonProblem(declaration.reason);

    if (problem) badReason.push({ key: declaration.key, problem });

    if (!(declaration.key in ledger)) unlisted.push(declaration.key);
  }

  const stale = Object.entries(ledger)
    .filter(([key, entry]) => {
      const declaration = byKey.get(key);

      return (
        !declaration ||
        declaration.kind !== entry.kind ||
        declaration.reason !== entry.reason
      );
    })
    .map(([key]) => key);

  return { badReason, unlisted, stale, unparseable, duplicate };
}

export type RateLimitHelperLedgerEntry = {
  /** The tracking issue that migrates the route onto a factory. */
  issue: number;
  /** Why the route cannot move onto a factory yet (not a deferral word: see `rateLimitReasonProblem`). */
  reason: string;
};

export type RateLimitHelperLedgerResult = {
  /** Handlers that call `checkRouteRateLimit(` and are not in the ledger. */
  unlisted: string[];
  /** Ledger entries whose handler no longer makes the call. */
  stale: string[];
  /** Entries with a bad issue number or a missing, short or placeholder reason. */
  badEntry: { key: string; problem: string }[];
  /** Files the gate could not tokenize. */
  unparseable: string[];
};

/**
 * ADR-0193 migration step 4: a hand-rolled route that cannot move onto a route
 * factory yet and is high-risk calls `checkRouteRateLimit` explicitly, and is
 * listed in a committed ledger with an issue number and a reason. Same
 * one-directional shape as the opt-out ledger: a new call is a reviewed diff, a
 * ledger entry whose call is gone fails with an instruction to delete it.
 *
 * Only files under `src/pages/api/` count: the helper's own definition and its
 * unit tests are not route handlers. The lexer skips comments and strings, so a
 * docblock mentioning the helper is not a call.
 */
export function evaluateRateLimitHelperLedger(
  files: readonly { path: string; content: string }[],
  ledger: Readonly<Record<string, RateLimitHelperLedgerEntry>>
): RateLimitHelperLedgerResult {
  const called = new Set<string>();
  const unparseable: string[] = [];

  for (const file of files) {
    if (!file.path.startsWith("src/pages/api/")) continue;
    if (!file.content.includes("checkRouteRateLimit")) continue;

    const tokens = lex(file.content);

    if (!tokens) {
      unparseable.push(
        `${file.path} — the file could not be tokenized (unterminated string or comment, or an unsupported literal)`
      );
      continue;
    }

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;

      if (
        token.type !== "ident" ||
        token.value !== "checkRouteRateLimit" ||
        !isPunct(tokens[i + 1], "(")
      ) {
        continue;
      }

      let handler = "?";

      for (let j = i - 1; j >= 1; j -= 1) {
        const back = tokens[j]!;

        if (
          back.type !== "ident" ||
          (back.value !== "const" && back.value !== "function")
        ) {
          continue;
        }

        const word = (index: number): string | undefined => {
          const found = tokens[index];

          return found?.type === "ident" ? found.value : undefined;
        };
        // `export const X`, `export function X` and `export async function X`.
        const exported =
          word(j - 1) === "export" ||
          (back.value === "function" &&
            word(j - 1) === "async" &&
            word(j - 2) === "export");

        if (!exported) continue;

        handler = keyName(tokens[j + 1]) ?? "?";
        break;
      }

      if (handler === "?") {
        unparseable.push(
          `${file.path} — a checkRouteRateLimit call outside an exported handler; the ledger key needs its name`
        );
        continue;
      }

      called.add(`${file.path}#${handler}`);
    }
  }

  const badEntry: RateLimitHelperLedgerResult["badEntry"] = [];

  for (const [key, entry] of Object.entries(ledger)) {
    if (!Number.isInteger(entry.issue) || entry.issue < 1) {
      badEntry.push({ key, problem: "the issue is not a positive integer" });
    }

    const problem = rateLimitReasonProblem(entry.reason);

    if (problem) badEntry.push({ key, problem });
  }

  return {
    unlisted: [...called].filter((key) => !(key in ledger)),
    stale: Object.keys(ledger).filter((key) => !called.has(key)),
    badEntry,
    unparseable
  };
}
