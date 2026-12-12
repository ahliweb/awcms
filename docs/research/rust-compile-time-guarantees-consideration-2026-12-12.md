🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](rust-compile-time-guarantees-consideration-2026-12-12.id.md)

# Rust's compile-time guarantees — what transfers to AWCMS, and what does not

- Version: 0.1.0
- Date: 2026-12-12
- Status: RESEARCH / CONSIDERATION. It recommends but decides nothing. Adopting Rust anywhere in this repository would need an ADR and the owner's decision, because [`../../AGENTS.md`](../../AGENTS.md) makes the repository **Bun-only** and that rule is not set aside by a research document.
- Scope: the question asked — Rust's complete compile-time checking, its elimination of memory-management errors, and its other advantages, assessed for _this_ repository at `main` `7b396344`.
- Verdict in one line: **do not adopt Rust now; adopt the type-level discipline that Rust popularised, which is transferable today and partly already present.** Reasoning in §2 and §6.
- Document changeset: first version.

## 1. What Rust actually guarantees

Stating this precisely matters, because the popular summary ("Rust has no memory
bugs") is both too strong and too weak.

**The mechanism.** Rust's type system tracks _ownership_: every value has one
owner, and a borrow of it is either one mutable reference or any number of
shared ones, never both at once. Lifetimes make the compiler reject a reference
that could outlive what it points to. Values are released deterministically when
the owner goes out of scope, so there is no garbage collector and no manual
`free`. `Send` and `Sync` extend the same discipline across threads, which is
why safe Rust also rules out data races — a guarantee C and C++ do not make even
with perfect memory discipline.

**What is proven, and by whom.** The guarantee is not a claim of good intent:
RustBelt gave the first formal, machine-checked safety proof for a realistic
subset of Rust, built in Coq on the Iris framework, and — this is the part that
matters for real systems — it is _extensible_, stating the verification
condition a library using `unsafe` must satisfy to count as a safe extension of
the language. The authors verified several widely used libraries that way.

**The honest limits.**

- `unsafe` is an escape hatch, and inside it the guarantees are the programmer's
  to uphold. A system's real safety is the safety of its `unsafe` blocks and the
  abstractions over them.
- Memory safety is not correctness. Rust will not stop an authorisation bug, a
  missing tenant predicate, an N+1 query or a wrong retention period.
- Rust prevents leaks only partly: a reference cycle through `Rc` still leaks,
  and `mem::forget` is safe.
- Deadlocks, logic races over a database row, and integer overflow in release
  builds are not covered.

**The field evidence.** Google reports Android's memory-safety vulnerabilities
falling from about **76% of all vulnerabilities in 2019 to about 24% in 2024**,
and below 20% in 2025 (provisional), as new code moved to memory-safe
languages; it also reports the rollback rate for medium and large Rust changes
in Android at roughly a quarter of the C++ rate. Read that first figure
carefully: it is a share **of all vulnerabilities**, not a share of code, and the
decline tracks new code being written in memory-safe languages rather than old
code being rewritten.

## 2. Why the headline benefit does not apply to this repository

This repository is TypeScript executed by Bun, on a garbage-collected runtime
with bounds-checked arrays and no pointer arithmetic. **The defect class Rust's
ownership system eliminates is one this repository structurally cannot have.**

That is not speculation about the code; it is what the evidence says. The
point-in-time security and performance review of 2026-12-11
([`security-performance-review-2026-12-11.md`](security-performance-review-2026-12-11.md))
produced 51 public findings and 16 private ones, with **0 critical and 0 high**.
Their subject matter is authorisation, tenant isolation, rate limiting, PII in
error text, query plans, retention windows and header validation. Not one is a
use-after-free, a double free, a buffer overflow or a data race over memory.

So "Rust prevents memory bugs" is true, and buys this repository nothing
directly. Any honest case for Rust here has to rest on its _other_ properties,
which is what §3 and §5 examine.

## 3. Rust's other advantages, and whether each one transfers

| Rust property                                            | Transferable to this repo today?     | How                                                                                         |
| -------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------- |
| Make illegal states unrepresentable (sum types, no null) | **Yes, and mostly unused**           | branded types and discriminated unions in TypeScript — see §4                               |
| `Result` instead of exceptions for expected failure      | **Yes, and already the house style** | 166 files already return `{ ok: true \| false }` shapes                                     |
| Exhaustive `match`, checked at compile time              | **Yes, barely used**                 | `never`-typed default branches; only 2 files do this now                                    |
| `#[must_use]` — an ignored result is a warning           | Partly                               | lint-level, not type-level, in TypeScript                                                   |
| Deterministic destruction (RAII)                         | Conceptually                         | already mirrored by `SET LOCAL` inside a transaction and by lease-and-release in the outbox |
| No data races across threads (`Send`/`Sync`)             | Not applicable                       | the server model here is not shared-memory threading                                        |
| No GC pauses, predictable latency                        | Only with a rewrite                  | and the latency profile here is dominated by PostgreSQL, not by GC                          |
| Zero-cost abstractions, C-class throughput               | Only with a rewrite                  | no measured hot path justifies it yet — see §5                                              |
| One toolchain (cargo, clippy, miri)                      | Not applicable                       | the repo already has a 80-gate `bun run check` chain                                        |

## 4. What this repository should take from Rust, concretely

Four findings from reading the code at this commit, each a Rust idea expressible
in TypeScript with no new dependency and no stack change.

**4.1 Branded types for validated values — the highest-value gap.** There are
**no branded or nominal types in `src/` at this commit** (searched for
`__brand` and `Brand<`). Every validated identifier is still a `string` once
validated, so the type system cannot tell a UUID that has been checked from one
that has not. Rust's answer is a newtype: `struct TenantId(Uuid)`, which a raw
string cannot be passed as.

This is not an abstract improvement. Finding A-SEC-06 (#1958, now closed) was
precisely _an unvalidated tenant header reaching a code path that assumed it was
a UUID_. A branded `TenantId` makes that a compile error at every call site
forever, rather than a validation call that each new route must remember. The
same argument applies to the tenant context set with `SET LOCAL` and to the
pinned grant arrays in #2053.

**4.2 Exhaustiveness checks where a new variant must not be silently ignored.**
Only 2 files use a `never`-typed exhaustiveness check. Every place that switches
on a work class, a disposition, a lead status or an assurance level is a place
where adding a variant should break the build rather than fall through a
`default`.

**4.3 Formalise the `Result` convention that already exists.** 166 files return
`{ ok: true ... } | { ok: false ... }`. That _is_ Rust's `Result`, written by
hand. Giving it one shared type and one helper would make the convention
checkable rather than repeated, and would pair well with
`bun run db:transaction-swallow:check`, which exists because a swallowed error
is the failure mode this convention is meant to prevent.

**4.4 Consider `exactOptionalPropertyTypes`.** `tsconfig.json` extends
`astro/tsconfigs/strict` and adds `noUncheckedIndexedAccess` and
`noImplicitOverride`, which is already strong. `exactOptionalPropertyTypes` is
the remaining flag that moves "absent" and "present but undefined" from
indistinguishable to distinguishable — the nearest TypeScript gets to Rust's
`Option<T>` being a real type rather than a convention. It should be assessed
for the churn it would cause before being enabled, not switched on blind.

None of these four require Rust. All four are the reason Rust's type system is
admired, applied to the language this repository is written in.

## 5. Where Rust would genuinely fit, if anywhere

Assessed against this repository rather than in general:

- **A CPU-bound hot path, compiled to WebAssembly.** The plausible candidate is
  cryptographic or CBOR work in the WebAuthn verifier. Against it: that code is
  deliberately small, dependency-free and already measured with p99 and maximum
  bounds, and a WASM path would add a toolchain, a second implementation to keep
  in sync, and a new supply-chain surface — against a §2 dependency budget of
  two runtime packages. **Not justified by current evidence.**
- **A sidecar for sustained numeric or streaming work.** Nothing in the
  repository currently shows that shape. If issue #1968 (the unmeasured
  O(tenant × consumer) dispatcher cost) turns out to be CPU-bound rather than
  database-bound, that measurement — not a preference — would be the first real
  evidence for a native component.
- **Tooling outside the deployable.** A load generator or fixture tool could be
  Rust without touching the Bun-only rule, because it is not shipped. It would
  still be a second toolchain for maintainers to install.

The pattern across all three: **the case for Rust here would have to start with
a measurement, and no such measurement exists yet.** The repository's own method
(§3.12 of [`../awcms/architecture-scientific-basis.md`](../awcms/architecture-scientific-basis.md))
says capacity claims need an open-loop measurement and an accepted baseline,
neither of which exists; adopting a language on the strength of an unmeasured
hunch would violate the same standard the repository applies to its own
performance claims.

## 6. Recommendation

1. **Do not introduce Rust into `src/` now.** The guarantee it is famous for
   addresses a defect class this stack does not have (§2), and the costs — a
   second toolchain, a second language for every maintainer, a split build, a
   larger supply-chain surface — are immediate and certain while the benefit is
   unmeasured.
2. **Adopt §4.1 first** (branded types for validated identifiers). It is the one
   item with a documented defect behind it (#1958) and it is cheap.
3. **Then §4.2 and §4.3**, which are small and raise the floor.
4. **Assess §4.4** for churn before enabling it.
5. **Revisit Rust only on evidence**, and let #1968's measurement be the
   trigger. If a CPU-bound hot path is found, a WASM component for that one path
   is the smallest step that could pay — not a rewrite.

Any of steps 1–5 that change a repository standard need an ADR per
[`../../GOVERNANCE.md`](../../GOVERNANCE.md); step 1 in particular is a standing
rule in `AGENTS.md` and only the owner can change it.

## 7. Bibliography

Status values follow [`../awcms/architecture-scientific-basis.md`](../awcms/architecture-scientific-basis.md) §2.

| Reference                                                                                                                                                                                     | Basis for                                    | Status                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Jung, R., Jourdan, J.-H., Krebbers, R. and Dreyer, D. (2018), RustBelt: Securing the Foundations of the Rust Programming Language, PACMPL 2(POPL), art. 66; <https://doi.org/10.1145/3158154> | §1, the formal proof                         | verified (search, 2026-12-12)                                                                                                       |
| Jung, R., Jourdan, J.-H., Krebbers, R. and Dreyer, D. (2021), Safe Systems Programming in Rust, CACM 64(4)                                                                                    | §1                                           | canonical record, not re-opened                                                                                                     |
| Jung, R. et al. (2020), Stacked Borrows: An Aliasing Model for Rust, PACMPL 4(POPL)                                                                                                           | §1, aliasing discipline                      | canonical record, not re-opened                                                                                                     |
| Astrauskas, V., Matheja, C., Poli, F., Müller, P. and Summers, A. J. (2020), How Do Programmers Use Unsafe Rust?, PACMPL 4(OOPSLA)                                                            | §1, the `unsafe` limit                       | canonical record, not re-opened                                                                                                     |
| Evans, A. N., Campbell, B. and Soffa, M. L. (2020), Is Rust Used Safely by Software Developers?, ICSE                                                                                         | §1                                           | canonical record, not re-opened                                                                                                     |
| Xu, H., Chen, Z., Sun, M., Zhou, Y. and Lyu, M. R. (2021), Memory-Safety Challenge Considered Solved? An In-Depth Study with All Rust CVEs, ACM TOSEM 31(1)                                   | §1, empirical limits                         | canonical record, not re-opened                                                                                                     |
| Google (2024–2025), Android security reporting on memory-safety vulnerability share and Rust rollback rates                                                                                   | §1, field evidence                           | verified (search, 2026-12-12): 76% (2019) to about 24% (2024), below 20% in 2025 provisional; share of vulnerabilities, not of code |
| Wadler, P. (1990), Linear Types Can Change the World!, Programming Concepts and Methods                                                                                                       | §3, affine/linear typing behind ownership    | canonical record, not re-opened                                                                                                     |
| Strom, R. E. and Yemini, S. (1986), Typestate: A Programming Language Concept for Enhancing Software Reliability, IEEE TSE 12(1)                                                              | §4.1, §4.2                                   | canonical record, not re-opened                                                                                                     |
| US ONCD (2024), Back to the Building Blocks: A Path Toward Secure and Measurable Software                                                                                                     | §1, policy context for memory-safe languages | canonical record, not re-opened                                                                                                     |
| CISA and NSA (2023), The Case for Memory Safe Roadmaps                                                                                                                                        | §1                                           | canonical record, not re-opened                                                                                                     |

## 8. Related documents

- [`../awcms/architecture-scientific-basis.md`](../awcms/architecture-scientific-basis.md) — the architectural rules and their basis.
- [`../awcms/implementation-scientific-basis.md`](../awcms/implementation-scientific-basis.md) — the two-dependency surface this document's §5 weighs against.
- [`../awcms/performance-scalability-security-basis.md`](../awcms/performance-scalability-security-basis.md) — the measurement standard §5 applies.
- [`security-performance-review-2026-12-11.md`](security-performance-review-2026-12-11.md) — the finding set §2 relies on.

## Changelog

### 2026-12-12 - v0.1.0

- First version. Assesses Rust's ownership-based compile-time guarantees (with the RustBelt proof and Google's Android field data, both verified) against this repository's actual defect classes, finds the headline memory-safety benefit inapplicable to a garbage-collected TypeScript stack, and instead identifies four transferable type-level practices — branded types (absent at this commit), exhaustiveness checks (2 files), the `Result` convention (already in 166 files) and `exactOptionalPropertyTypes` — with a recommendation not to adopt Rust until a measurement justifies it.
