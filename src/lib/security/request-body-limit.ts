import { fail } from "../../modules/_shared/api-response";

export type BodySizeTier = "default" | "large";

export const BODY_SIZE_TIER_BYTES: Record<BodySizeTier, number> = {
  default: 128 * 1024,
  large: 5 * 1024 * 1024
};

/** No tier may exceed this without an explicit, reviewed change. */
export const BODY_SIZE_HARD_CEILING_BYTES = 10 * 1024 * 1024;

export type BodyReadResult<T> =
  { tooLarge: false; value: T } | { tooLarge: true; limitBytes: number };

/**
 * What `readJsonBody` answers, with the one distinction its caller usually needs
 * and the plain `BodyReadResult` cannot express.
 *
 * `value: null` means the body was EMPTY. `malformed: true` means bytes arrived
 * and were not JSON. Collapsing those two into one `null` — which this function
 * used to do — turns a route's "Request body must be valid JSON" 400 into a
 * field-validation 400 with a different sentence, or into a silent accept for a
 * route where an empty body is legitimate. Both are wrong answers to a question
 * the caller is entitled to ask.
 */
export type JsonBodyReadResult<T> =
  | { tooLarge: false; malformed: false; value: T | null }
  | { tooLarge: false; malformed: true; value: null }
  | { tooLarge: true; limitBytes: number };

function resolveLimitBytes(tier: BodySizeTier): number {
  return BODY_SIZE_TIER_BYTES[tier];
}

function parseDeclaredLength(request: Request): number | null {
  const header = request.headers.get("content-length");

  if (header === null) {
    return null;
  }

  const parsed = Number(header);

  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Exported (Issue ahliweb/omes#199) for callers that need the RAW body text
 * itself under the same streaming size cap `readJsonBody` already enforces
 * — e.g. the worker envelope routes, which hash/sign the exact raw bytes and
 * therefore cannot go through `readJsonBody`'s parse-and-discard-the-text
 * shape.
 */
export async function readCappedText(
  request: Request,
  limitBytes: number
): Promise<{ tooLarge: false; text: string } | { tooLarge: true }> {
  const bytes = await readCappedBytes(request, limitBytes);

  return bytes.tooLarge
    ? { tooLarge: true }
    : { tooLarge: false, text: new TextDecoder().decode(bytes.bytes) };
}

/**
 * Bytes collected in ONE growing buffer, not as a list of the pieces that
 * arrive: the sender chooses the size of the pieces, and a list of tiny ones
 * costs many times the memory of the bytes in them (Issue #2323). The buffer
 * doubles, but not beyond `most`, the length the reader accepts.
 */
function collectBytes() {
  let buffer = new Uint8Array(0);
  let length = 0;

  return {
    length: () => length,
    append(piece: Uint8Array, most: number): void {
      const needed = length + piece.byteLength;

      if (needed > buffer.byteLength) {
        const grown = new Uint8Array(
          Math.max(needed, Math.min(buffer.byteLength * 2, most))
        );

        grown.set(buffer.subarray(0, length));
        buffer = grown;
      }

      buffer.set(piece, length);
      length = needed;
    },
    /** Exactly the bytes that arrived; the room left in the buffer is let go. */
    bytes(): Uint8Array {
      buffer = buffer.slice(0, length);

      return buffer;
    }
  };
}

/**
 * The RAW body bytes under the same streaming size cap (Issue #1143, security
 * review L-5): a signature computed over decoded-then-re-encoded text is not a
 * signature over what the provider sent (an invalid UTF-8 sequence decodes to
 * U+FFFD and re-encodes differently), so an HMAC check must see these bytes.
 */
export async function readCappedBytes(
  request: Request,
  limitBytes: number
): Promise<{ tooLarge: false; bytes: Uint8Array } | { tooLarge: true }> {
  const declaredLength = parseDeclaredLength(request);

  if (declaredLength !== null && declaredLength > limitBytes) {
    return { tooLarge: true };
  }

  const body = request.body;

  if (!body) {
    return { tooLarge: false, bytes: new Uint8Array(0) };
  }

  const reader = body.getReader();
  const collected = collectBytes();

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;

    if (collected.length() + value.byteLength > limitBytes) {
      await reader.cancel().catch(() => {});
      return { tooLarge: true };
    }

    collected.append(value, limitBytes);
  }

  return { tooLarge: false, bytes: collected.bytes() };
}

export type StagedBodyRead =
  | { outcome: "complete"; bytes: Uint8Array }
  /** Longer than the limit. Nothing is lost: a call with a larger limit reads on. */
  | { outcome: "over-limit" }
  /** It never arrived in full: the deadline passed, or the sender went away. */
  | { outcome: "incomplete" };

export type StagedBody = {
  readWithin(limitBytes: number): Promise<StagedBodyRead>;
  /**
   * Gives up what was not read, and says whether that can be anything. If so,
   * the rest may still be on its way, and the answer must close the connection
   * (`connection: close`) instead of leaving it to be used again.
   */
  discard(): Promise<boolean>;
};

/**
 * A body read in STAGES, for a route that takes a large body only from a caller
 * who has proved something first (Issue #2323, the Meta webhook). The route
 * asks for the body within a small limit; what does not fit stays unread until
 * the route asks again with a larger one, or discards it.
 *
 * `deadlineMs` bounds the whole read, from this call on. Without it, a sender
 * who is slow on purpose decides how long the part already read stays in
 * memory.
 */
export function openStagedBody(
  request: Request,
  deadlineMs: number
): StagedBody {
  const declaredLength = parseDeclaredLength(request) ?? 0;
  const collected = collectBytes();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  let cutShort = false;

  const timer = setTimeout(() => {
    cutShort = true;
    // Ends a `read()` that is waiting for the sender.
    void reader?.cancel().catch(() => {});
  }, deadlineMs);

  return {
    async readWithin(limitBytes) {
      // Announced as larger: not a byte of it is read.
      const fits = () =>
        Math.max(declaredLength, collected.length()) <= limitBytes;

      if (fits()) reader ??= request.body?.getReader();

      while (reader && fits() && !cutShort) {
        const piece = await reader.read().catch(() => null);

        if (piece === null) cutShort = true;
        else if (piece.done) break;
        else collected.append(piece.value, limitBytes);
      }

      if (cutShort) return { outcome: "incomplete" };
      if (!fits()) return { outcome: "over-limit" };

      complete = true;
      clearTimeout(timer);

      return { outcome: "complete", bytes: collected.bytes() };
    },
    async discard() {
      clearTimeout(timer);
      await reader?.cancel().catch(() => {});

      return !complete;
    }
  };
}

/**
 * A JSON body or an address holds the character U+0000, or a JSON body half of a
 * surrogate pair. PostgreSQL has no text with either. The first is a database
 * error. The second is one in `jsonb`, and a text column gets U+FFFD instead, so
 * what is stored is not what was sent.
 *
 * Thrown, not returned: a route has nothing to decide here, and the answer is
 * the same everywhere. `defineTenantRoute` gives it as the refusal of `prepare`
 * (after the permission), and the middleware for every other route.
 */
export class UnstorableTextError extends Error {
  constructor() {
    super("The request holds a character that cannot be stored.");
    this.name = "UnstorableTextError";
  }

  /** A new answer each time: the body of a `Response` can be read only once. */
  get response(): Response {
    return fail(400, "VALIDATION_ERROR", this.message);
  }
}

/** Runs `run` and answers an `UnstorableTextError` that it lets through. */
export async function answerUnstorableText<T>(
  run: () => T | Promise<T>
): Promise<T | Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof UnstorableTextError) return error.response;
    throw error;
  }
}

/** JSON can write such a character only as one of these escapes. */
const UNSTORABLE_ESCAPE = /\\u(?:0000|d[89a-f])/i;

/**
 * Throws when a text or a key of `value`, parsed from the JSON `text`, holds
 * U+0000 or half of a surrogate pair. For a route that parses its body itself;
 * `readJsonBody` calls it.
 *
 * The raw text comes first because it is cheap and settles nearly every body.
 * The escape alone proves nothing: `"\\u0000"` is a backslash and five
 * characters, and two halves in the right order are one character. A list of
 * what is left to look at, not recursion: the sender chooses how deep it goes.
 */
export function refuseUnstorableText(text: string, value: unknown): void {
  if (!UNSTORABLE_ESCAPE.test(text)) return;

  const left = [value];

  while (left.length > 0) {
    const next = left.pop();

    if (typeof next === "string") {
      if (next.includes("\u0000") || !next.isWellFormed()) {
        throw new UnstorableTextError();
      }
    } else if (typeof next === "object" && next !== null) {
      for (const [key, entry] of Object.entries(next)) left.push(key, entry);
    }
  }
}

/**
 * The same for the path or the query of an API request: a URL writes U+0000 as
 * `%00`, and only so. A page is left alone: it ignores a filter that it does not
 * know and still opens.
 */
export function refuseUnstorableUrl(url: string): void {
  if (url.includes("%00") && new URL(url).pathname.startsWith("/api/")) {
    throw new UnstorableTextError();
  }
}

/**
 * `allowUnstorableText` is for a webhook: the provider sends a refused message
 * again and again, and nobody there can take the character out.
 */
export async function readJsonBody<T = unknown>(
  request: Request,
  tier: BodySizeTier = "default",
  options: { allowUnstorableText?: boolean } = {}
): Promise<JsonBodyReadResult<T>> {
  const limitBytes = resolveLimitBytes(tier);
  const textResult = await readCappedText(request, limitBytes);

  if (textResult.tooLarge) {
    return { tooLarge: true, limitBytes };
  }

  if (textResult.text.length === 0) {
    return { tooLarge: false, malformed: false, value: null };
  }

  let value: T;

  try {
    value = JSON.parse(textResult.text) as T;
  } catch {
    return { tooLarge: false, malformed: true, value: null };
  }

  if (!options.allowUnstorableText) {
    refuseUnstorableText(textResult.text, value);
  }

  return { tooLarge: false, malformed: false, value };
}

/**
 * Capped replacement for `await request.formData()` on
 * `application/x-www-form-urlencoded` — the only content type the routes in this
 * repo reach `formData()` for (each branches on the header first).
 *
 * `URLSearchParams` rather than `FormData`, and the difference is worth naming:
 * `request.formData()` reads the whole body before it returns anything, with no
 * bound, which is the defect. Reading capped text and parsing it gives the same
 * `.get(name)` surface with a ceiling in front of it.
 *
 * NOT a substitute for `multipart/form-data`: a multipart body parsed this way
 * yields nothing rather than failing loudly. No route here sends one — file
 * upload goes direct to R2 through a presigned session — and a route that starts
 * to needs a real parser, not this.
 */
export async function readFormBody(
  request: Request,
  tier: BodySizeTier = "default"
): Promise<BodyReadResult<URLSearchParams>> {
  const limitBytes = resolveLimitBytes(tier);
  const textResult = await readCappedText(request, limitBytes);

  if (textResult.tooLarge) {
    return { tooLarge: true, limitBytes };
  }

  return { tooLarge: false, value: new URLSearchParams(textResult.text) };
}

/** Drop-in replacement for `await request.text()`, capped at `tier`'s limit. */
export async function readTextBody(
  request: Request,
  tier: BodySizeTier = "default"
): Promise<BodyReadResult<string>> {
  const limitBytes = resolveLimitBytes(tier);
  const textResult = await readCappedText(request, limitBytes);

  if (textResult.tooLarge) {
    return { tooLarge: true, limitBytes };
  }

  return { tooLarge: false, value: textResult.text };
}

/**
 * The body bytes as received, capped at `tier`'s limit, and the same bytes as
 * text. A signature covers the bytes; a parser reads the text.
 */
export async function readByteBody(
  request: Request,
  tier: BodySizeTier = "default"
): Promise<BodyReadResult<{ bytes: Uint8Array; text: string }>> {
  const limitBytes = resolveLimitBytes(tier);
  const result = await readCappedBytes(request, limitBytes);

  if (result.tooLarge) {
    return { tooLarge: true, limitBytes };
  }

  const text = new TextDecoder().decode(result.bytes);

  return { tooLarge: false, value: { bytes: result.bytes, text } };
}

export function bodyTooLargeResponse(limitBytes: number): Response {
  return fail(
    413,
    "PAYLOAD_TOO_LARGE",
    `Request body exceeds the maximum allowed size of ${limitBytes} bytes.`,
    {},
    undefined,
    { connection: "close" }
  );
}

/** Cheap global-only pre-check for `src/middleware.ts` — defense-in-depth, not the primary enforcement (see `readJsonBody`). */
export function checkContentLengthCeiling(request: Request): boolean {
  const declaredLength = parseDeclaredLength(request);

  return (
    declaredLength === null || declaredLength <= BODY_SIZE_HARD_CEILING_BYTES
  );
}
