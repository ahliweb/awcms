/**
 * Repairs duplicate `_key`s in a stored Portable Text document so that it
 * passes the write-time uniqueness rule in `portable-text-validation.ts`.
 *
 * ## Why this exists
 *
 * Before that rule, the editor handed out `b1`, `b2`, ... from a counter that
 * restarted on every page load, so any article of two or more paragraphs that
 * gained a block through the editor holds a duplicate `b1`; a link inserted
 * twice in one block could repeat `k1`. Such an article is valid data that the
 * validator now refuses, and the editor must be able to load it and save it
 * again. The validator itself stays stateless and strict; this repair runs on
 * the CLIENT at load time (editor and preview overlay) and on the server when
 * a revision is restored.
 *
 * ## Semantics (scope is per array, same as the validator)
 *
 * - Top-level nodes and the `children` of one block: the FIRST holder of a
 *   key keeps it, every later holder gets a fresh key. Span keys are never
 *   referenced, so renaming is lossless.
 * - `markDefs` of one block: a mark references its definition by key, and the
 *   renderer builds a `Map` in which the LAST definition of a key wins
 *   (`annotationMap` in `portable-text-rendering.ts`). So the last definition
 *   is kept and earlier ones are dropped: every existing mark keeps pointing at
 *   exactly what it rendered as before. Nothing is renamed, so no mark needs
 *   rewriting.
 * - Keys that are already unique are never touched, and a node that needs no
 *   change is returned by reference (opaque gallery and videoNews payloads stay
 *   byte-identical unless their own top-level `_key` collides).
 * - Idempotent: repairing a repaired document changes nothing.
 *
 * Pure module: no DOM, no database, no I/O.
 */

export type KeyMinter = (prefix: string, taken: ReadonlySet<string>) => string;

export type KeyRepairResult = { document: unknown; changed: boolean };

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Deterministic minter with one cursor per prefix: it never restarts from 1,
 * and `taken` is a Set, so a call is O(1) amortized and a whole repair is linear.
 */
export function createKeyMinter(): KeyMinter {
  const cursors = new Map<string, number>();
  return (prefix, taken) => {
    let n = cursors.get(prefix) ?? 0;
    let key: string;
    do {
      n += 1;
      key = prefix + n;
    } while (taken.has(key));
    cursors.set(prefix, n);
    return key;
  };
}

const keyOf = (v: unknown): string | undefined =>
  isRec(v) && typeof v._key === "string" ? v._key : undefined;

/** First holder of a key keeps it; later holders get a minted key. */
function dedupe(list: unknown[], prefix: string, mint: KeyMinter): unknown[] {
  const taken = new Set(list.map(keyOf).filter(Boolean) as string[]);
  const seen = new Set<string>();
  let changed = false;
  const out = list.map((n) => {
    const k = keyOf(n);
    if (k === undefined) return n;
    if (!seen.has(k)) return (seen.add(k), n);
    const key = mint(prefix, taken);
    taken.add(key);
    seen.add(key);
    changed = true;
    return { ...(n as Rec), _key: key };
  });
  return changed ? out : list;
}

export function repairPortableTextKeys(
  document: unknown,
  mint: KeyMinter
): KeyRepairResult {
  if (!Array.isArray(document)) return { document, changed: false };

  const nodes = dedupe(document, "b", mint);
  let changed = nodes !== document;
  const out = nodes.map((node) => {
    if (!isRec(node)) return node;
    let next: Rec = node;
    const { children, markDefs } = node;

    if (Array.isArray(children)) {
      const fixed = dedupe(children, "s", mint);
      if (fixed !== children) next = { ...next, children: fixed };
    }

    if (Array.isArray(markDefs)) {
      // The last definition of a key wins, as in the renderer's Map.
      const last = new Map(markDefs.map((d, i) => [keyOf(d), i]));
      const kept = markDefs.filter(
        (d, i) => keyOf(d) === undefined || last.get(keyOf(d)) === i
      );
      if (kept.length !== markDefs.length) next = { ...next, markDefs: kept };
    }

    changed ||= next !== node;
    return next;
  });

  return { document: changed ? out : document, changed };
}
