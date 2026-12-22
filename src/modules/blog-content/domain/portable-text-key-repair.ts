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

/** Smallest `${prefix}${n}` not in `taken`; deterministic. */
export const defaultKeyMinter: KeyMinter = (prefix, taken) => {
  let n = 1;
  while (taken.has(prefix + n)) n += 1;
  return prefix + n;
};

/** First holder of a key keeps it; later holders get a minted key. */
function dedupe(list: unknown[], prefix: string, mint: KeyMinter): unknown[] {
  const taken = new Set<string>();
  for (const n of list)
    if (isRec(n) && typeof n._key === "string") taken.add(n._key);
  const seen = new Set<string>();
  let changed = false;
  const out = list.map((n) => {
    if (!isRec(n) || typeof n._key !== "string") return n;
    if (!seen.has(n._key)) return (seen.add(n._key), n);
    const key = mint(prefix, taken);
    taken.add(key);
    seen.add(key);
    changed = true;
    return { ...n, _key: key };
  });
  return changed ? out : list;
}

export function repairPortableTextKeys(
  document: unknown,
  mint: KeyMinter = defaultKeyMinter
): KeyRepairResult {
  if (!Array.isArray(document)) return { document, changed: false };

  let changed = false;
  const nodes = dedupe(document, "b", mint);
  const out = nodes.map((node) => {
    if (!isRec(node)) return node;
    let next: Rec = node;

    if (Array.isArray(node.children)) {
      const children = dedupe(node.children, "s", mint);
      if (children !== node.children) next = { ...next, children };
    }

    if (Array.isArray(node.markDefs)) {
      // The last definition of a key wins, as in the renderer's Map.
      const defs = node.markDefs;
      const kept = defs.filter(
        (d, i) =>
          !isRec(d) ||
          defs.findLastIndex((e) => isRec(e) && e._key === d._key) === i
      );
      if (kept.length !== defs.length) next = { ...next, markDefs: kept };
    }

    if (next !== node) changed = true;
    return next;
  });

  changed ||= nodes !== document;
  return changed ? { document: out, changed } : { document, changed };
}
