🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](process-singletons.id.md)

# Process-wide singletons and the classification gate

> Issue #1507, [ADR-0172](../adr/0172-more-than-one-application-process-per-node-is-supervised-inside-the-image-behind-an-opt-in-count-and-is-gated-on-the-state-that-assumes-one-process.md) Decision 4.

With `APP_PROCESS_COUNT` above 1 every process has its own copy of each
module-level `Map`, `Set`, `WeakMap` and reassignable `let`. For most of them
that is harmless; for a few it is a correctness or security effect. This page
explains the table that says which, and the gate that keeps it honest.

## The table

[`src/lib/server/process-singleton-registry.ts`](../../src/lib/server/process-singleton-registry.ts)
has one row per singleton, keyed `path#name`, with a class and a reason in
English and Indonesian. The classes:

| Class                | Meaning                                                                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pure_or_derived`    | A pure or derived value, a registry filled at boot from code, a warn-once flag, a per-request memo, browser-side state, or per-process capacity by design. Memory times N. |
| `bounded_staleness`  | Can differ between processes for a bounded time (a TTL, a failure window).                                                                                                 |
| `needs_coordination` | Can let a request through that another process would refuse, or is meaningless across processes. Each row names its `followUp`.                                            |

Tenant keys stay on every cache whatever its class (ADR-0172 Decision 6).

## The recount

The audit behind the ADR counted "33 module-level `Map`s found by grep". The
gate's scanner, which uses a wider definition (below), found **89** on
1 December 2026: 44 collections and 45 reassignable `let`s. The difference is
the definition, not growth.

## Needs coordination today (five rows)

| Singleton                                  | Effect with N processes                                                       | Follow-up                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------- |
| `rate-limit.ts#buckets`                    | Every limit multiplied by N without Redis                                     | ADR-0066 and #1503: Redis required above one process      |
| `policy-cache.ts#cache`                    | Stale-allow of a disabled ABAC policy                                         | #1482 (PR #1487): exact per-request version check         |
| `public-form-challenge.ts#burned`          | One challenge token can be redeemed once per process                          | PENDING: new issue (shared burn store)                    |
| `client-fingerprint.ts#ephemeralIpHashKey` | Without `AUTH_IP_HASH_SECRET` the same address hashes differently per process | PENDING: new issue (require the secret above one process) |
| `timing-token.ts#ephemeralTimingSecret`    | Without the timing secret a token issued by one process fails on another      | PENDING: new issue (require the secret above one process) |

## What the gate sees

`bun run runtime:singletons:check` (part of `bun run check`) scans every
non-test `src/**/*.ts` file for a declaration starting in column 0 that is:

- any `let`;
- a `const` `new Map`/`Set`/`WeakMap`/`WeakSet` that the same file mutates
  (`.set`, `.add`, `.delete`, `.clear`), or that is exported with a mutable
  type (a `ReadonlySet`/`ReadonlyMap` annotation means "never mutated");
- a `const` `[]` or `{}` that the same file mutates.

It is two-way: a singleton with no row fails, and a row whose singleton is gone
fails. It is a syntax scan. It does **not** see state inside a class instance or
a closure, a `const` object whose property is reassigned from another file,
`.astro` frontmatter (per request), or `scripts/` (jobs are separate
containers, ADR-0172 Decision 5). It keeps a new singleton from landing
unclassified; it does not prove that a classification is right.

## Adding a singleton

Add the row in the same change, with the class and both reasons. If the class is
`needs_coordination`, name the issue that owns the fix.
