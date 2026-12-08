🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](module-graph-reconciliation-specification.id.md)

# Module dependency graphs — reconciliation specification

- Version: 0.1.0
- Date: 2026-12-01
- Status: PROPOSED specification, pre-Gate 9. It does not supersede any ADR and approves no gate. No code, fixture file, dependency or gate change is made by this document.
- Related issue: #1543 (acceptance: synthetic fixtures, no hidden exception, precision/recall and overhead plan)
- Builds on: [`modular-architecture-fitness-research.md`](modular-architecture-fitness-research.md) (research proposal merged in #1546). That document holds the baseline blobs, the F01-F07 fixture list and the bibliography; this one measures the existing gates against the code and turns the proposal into a design that can be implemented and judged.
- Evidence snapshot: `origin/main` at `f5ccee96` (2026-12-01). Items marked MEASURED were run in a throwaway checkout on that commit; items marked STATIC were read only.
- Not in scope: #1544 (data ownership), #1545 (transaction and event guarantees, specified separately in a sibling document, not linked here), any new module, any change to ADR-0011, ADR-0013 or ADR-0043.

## 1. Edge kinds are different graphs

The issue asks to distinguish lifecycle DAG, source imports, capabilities, calls, events and data edges. The code already keeps three of them apart; this table fixes the vocabulary used below and shows where each lives.

| Edge kind                                    | Where it is declared or observable                    | Meaning                                                      | Gate today                                                                                                              |
| -------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Lifecycle (`dependencies`)                   | `ModuleDescriptor.dependencies`                       | boot and tenant-enablement ordering; a cycle is a hard error | `modules:dag:check` (`scripts/validate-module-graph.ts`, algorithm in `src/modules/_shared/module-dependency-graph.ts`) |
| Capability (`consumes`)                      | `ModuleDescriptor.capabilities.consumes[].providedBy` | source-level relation that deliberately implies no ordering  | none that checks it against imports; used only as an allowance by `tests/module-boundary.test.ts`                       |
| Source import (value/type/re-export/dynamic) | `import`/`export ... from`/`import()` between files   | actual coupling of one module's code to another's            | `tests/module-boundary.test.ts` (partial, see section 2)                                                                |
| Call (runtime wiring)                        | calls through ports and composition roots             | behavior; not visible to a static import gate                | none; ADR-0011 allows direct calls where recorded (the exceptions list)                                                 |
| Event publish/consume                        | event registry, consumer registry                     | asynchronous coupling                                        | `domain-events:consumers:check`; AsyncAPI checks                                                                        |
| Data read/write/reference                    | SQL, FKs, grants                                      | table ownership                                              | `modules:table-writes:check`; separate issue #1544                                                                      |

Flattening these into one graph is the failure the research warns about, and section 3 measures it: a graph of `dependencies` plus `consumes` contains cycles that are legitimate because `consumes` is non-ordering.

## 2. What the existing gates read, verified

All STATIC unless stated. File and line are at the snapshot.

| #   | Gate                                                                   | Reads                                                                                                                                                                                             | Does not read (verified)                                                                                                                                    | Non-vacuity guard                                                        |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| G1  | `modules:dag:check`                                                    | the descriptor registry only: self-dependency, duplicate, missing key, cycle by Kahn's algorithm; plus `src/lib/<x>` directory names against module keys and 6 aliases                            | any source file; it is "no I/O" by design (`scripts/validate-module-graph.ts:1-10`). It reports `OK` for a module that imports another without declaring it | fails when `src/lib` lists 0 namespaces (`:115`)                         |
| G2  | `tests/module-boundary.test.ts`, module layer                          | per line, `from "../../<dir>/` in `src/modules/*/**/*.ts` except `_shared` (pattern `:236`, scan `:256-296`)                                                                                      | see section 3: dynamic `import()`, side-effect imports, any other relative depth, single quotes, non-`.ts` files                                            | `edges.length > 10` (`:376`), directory-to-key map complete (`:358-366`) |
| G3  | `tests/module-boundary.test.ts`, route layer                           | per line, `from "<any>/modules/<dir>/` (pattern `:239`, scan `:306-345`) in `src/pages/**/*.{ts,astro}` except `/admin/**`, edge attributed to the route's owner through `api.routes`             | dynamic and side-effect imports; `/admin/**` (bound elsewhere); routes with no owner (platform routes)                                                      | `edges.length > 50` (`:450`)                                             |
| G4  | `tests/lib-namespace-ownership.test.ts` (with G1)                      | `src/lib/<x>` names against module keys                                                                                                                                                           | what `src/lib` files import                                                                                                                                 | exception proven detected, not blind                                     |
| G5  | `scripts/lib/job-import-graph.ts` (+ `tests/job-import-graph.test.ts`) | file-level reachability from a job entry: static, re-export, side-effect, literal dynamic relative imports; reports non-literal dynamic, unresolved relative, bare specifiers and process escapes | type-only imports are deliberately not followed (erased before Bun runs). It answers "what can this process load", not "which module couples to which"      | pinned by fixture-tree tests                                             |
| G6  | `modules:compose:check`, `modules:composition:inventory:check`         | descriptor composition and inventory freshness                                                                                                                                                    | imports                                                                                                                                                     | counts modules                                                           |
| G7  | `modules:routes:check`                                                 | route prefix ownership                                                                                                                                                                            | imports                                                                                                                                                     | counts routes                                                            |
| G8  | `modules:table-writes:check`                                           | literal SQL single-writer, 48 recorded exceptions                                                                                                                                                 | dynamic SQL (stated out of scope in its header)                                                                                                             | counts tables                                                            |

The exception mechanism (G2, `tests/module-boundary.test.ts:112`) is a list of `{from, to, reason}` entries: six at the snapshot (`tenant_admin->identity_access`, `blog_content->seo_distribution`, `omes_control->workflow`, `procurement->workflow`, `hr_workforce->workflow`, `hr_workforce->identity_access`). A second test fails when an excused edge no longer exists or its reason is shorter than 40 characters (`:433`). Two foundation allowances widen it by policy: `logging` for modules and `logging` plus `identity_access` for routes, (`:106`, `:254`) each pinned by a test that fails if the list grows. There is no `owner`, `risk`, `evidence` or `expiry` field; several reasons end in an informal "Revisit if ..." sentence, which is the nearest thing to a review trigger.

## 3. Measured reconciliation (throwaway analysis, MEASURED)

Method. A single-use script (not committed; it lives outside the repository) read every `.ts` file under `src/modules/<dir>/**` except `_shared` (992 files), stripped comments with the repository's own `stripComments`, collected import specifiers of five kinds (static, type-only, re-export, literal dynamic, literal `require`), resolved relative specifiers to files, and mapped the target path to a module key from the descriptors. It also replayed the exact regex of G2 on the same files. Run time was 1 s under the machine's CI limiter. The script uses its own regexes, so it is an approximation, not an oracle; the numbers below describe this tree on this commit and will drift. Whether a committed resolver agrees with them is exactly what section 6 would measure.

| Quantity                                                            | Value (MEASURED)                                                                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| registered modules / directories with `module.ts`                   | 40 / 40                                                                                                                                                   |
| files scanned under `src/modules` (excluding `_shared`)             | 992, all `.ts` (no `.tsx` or `.astro` there)                                                                                                              |
| import specifiers by kind                                           | 2119 static, 571 type-only, 29 literal dynamic, 8 re-export, 0 `require`, 0 non-literal dynamic                                                           |
| relative specifiers that resolve to no file                         | 0                                                                                                                                                         |
| declared lifecycle edges (`dependencies`) / `consumes` edges        | 141 / 18                                                                                                                                                  |
| actual module-to-module source edges, full resolution               | 88                                                                                                                                                        |
| actual edges found by the G2 regex                                  | 85                                                                                                                                                        |
| edges the G2 regex misses                                           | 3: `booking->hr_workforce`, `hr_workforce->email`, `omnichannel_inbox->channel_accounts`; each reached only through a literal `import("../../<dir>/...")` |
| actual edges neither declared, consumed nor `logging`               | 6, exactly the six documented exceptions of section 2 (one to one)                                                                                        |
| cycles in the declared lifecycle graph                              | 0 (consistent with G1)                                                                                                                                    |
| strongly connected components in the actual source graph (size > 1) | 1: `blog_content` and `seo_distribution`                                                                                                                  |
| strongly connected components in `dependencies` plus `consumes`     | 2: `{channel_accounts, email, identity_access}` and `{blog_content, social_publishing}`; legitimate by design because `consumes` implies no ordering      |

Reading the table. (a) The only actual source cycle, `blog_content` and `seo_distribution`, is covered by a documented exception; no gate prints it, so nobody sees it unless they read the exception list. A strongly-connected-component report would show it and a baseline would pin it. (b) The three edges G2 misses are all declared today, so nothing is wrong yet; but the blind spot is real, as the mutation runs below show. (c) The exception list is currently honest: every actual undeclared edge is excused and nothing else is.

Mutation runs, MEASURED, temporary files removed afterwards (working tree clean). Module `booking` declares no dependency on `tax`.

| Temporary change in `src/modules/booking/application/`              | Result of `bun test tests/module-boundary.test.ts`                    |
| ------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `import { x } from "../../tax/module"` (static, depth 2)            | FAIL, edge `booking -> tax` reported: the control works for this form |
| same import one directory deeper (`sub/…`, `"../../../tax/module"`) | PASS, undetected                                                      |
| `import("../../tax/module")` (literal dynamic)                      | PASS, undetected                                                      |

Outside `src/modules` (MEASURED, coarse count of string literals containing `/modules/<dir>/`; includes comments and strings, so an upper bound):

| Area                  | Files | Files importing a module | Gate on direction                                                                                                       |
| --------------------- | ----- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `src/pages`           | 699   | 686                      | G3, except `/admin/**` and ownerless routes                                                                             |
| `src/lib`             | 182   | 24 (12 distinct modules) | none found by grep of `tests/` and `scripts/`; ADR-0043 constrains `src/lib` names, not what it imports. STATIC reading |
| `scripts`             | 201   | 81 (34 modules)          | none for module coupling (G5 is about process reachability)                                                             |
| `src/modules/_shared` | 51    | 0                        | not needed at present                                                                                                   |

No path alias exists to resolve: `tsconfig.json` has no `paths` and `astro.config.mjs` defines no alias (STATIC). The "alias" half of F03 is therefore vacuous today; barrels exist only as the 8 re-exports counted above.

## 4. Gap proposal (targeted, evidence-linked)

Each item names the measured or static evidence and the smallest extension. Nothing is a blanket ban, and nothing is applied before Gate 9.

| #   | Gap                                                               | Evidence                                                            | Proposed extension                                                                                                                                                                                                                                                                        | Does not change                                                                        |
| --- | ----------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| P1  | Module-layer edge collection is a regex on one import shape       | section 3: 3 missed edges; depth-3 and dynamic mutations pass       | Collect edges by resolving the specifier to a file and mapping the file to its module, for static, type-only, re-export and literal-dynamic forms. G5's resolver is a candidate to reuse; it must gain a flag to keep type-only imports, because G2's policy is that type coupling counts | the declared-or-excused rule; the 6 exceptions; the foundation lists                   |
| P2  | No report of source cycles                                        | section 3: one SCC invisible to every gate                          | Compute strongly connected components over the actual source graph and compare them with an SCC baseline of exactly the accepted cycles; a new SCC or a larger one fails; the baseline is a register entry (section 5)                                                                    | `modules:dag:check` semantics; legitimate optional dependencies stay valid             |
| P3  | Unresolved and non-literal imports are skipped silently           | section 3: 0 today, but the scanner would not notice a first one    | Report them as `unresolved`/`dynamic` and fail or mark the run incomplete (G5 already has the vocabulary); never green on a failed resolve                                                                                                                                                | nothing is banned; a documented allow entry per site is allowed                        |
| P4  | Scan set can shrink without notice                                | file-type coverage is `.ts` only; guards are `> 10` and `> 50`      | Assert scanned-file counts per scope against the filesystem (a drift guard), so an empty or partial glob is red, not green                                                                                                                                                                | existing guards stay                                                                   |
| P5  | `src/lib` -> `modules` direction has no gate and no ADR statement | 24 files import 12 modules (STATIC reading of imports and ADR-0043) | Owner question (section 9), not a proposal to forbid: decide whether the direction is intended; if yes, record it; if no, inventory and schedule                                                                                                                                          | nothing until the owner decides                                                        |
| P6  | Exception records have no owner, risk, evidence or expiry         | section 2: `{from, to, reason}` only                                | Add the fields of section 5, backfill the six entries, keep the "reason of at least 40 characters" rule                                                                                                                                                                                   | the six edges themselves; no exception is removed (bootstrap and auth invariants stay) |

Hidden-exception rule (acceptance): after P1 a new edge appears only as an entry or a declaration. The check that guarantees it is the existing "every import is declared, foundational, or documented" test run over the P1 edge set, plus P4's drift guard. No new allow-list that matches by pattern is introduced.

## 5. Exception register (proposed shape)

| Field                | Rule                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `kind`               | `source_edge` or `source_cycle` (the SCC baseline); no other kinds in this issue                                   |
| `from`, `to`         | module keys; for a cycle, the sorted member list                                                                   |
| `rationale`, `ref`   | at least 40 characters (kept) plus an ADR or issue reference                                                       |
| `owner`              | a named role, not a person                                                                                         |
| `risk` and `control` | what could go wrong and what limits it (for example the `resolveModuleEnabled` check named in the current reasons) |
| `evidence`           | the test or gate that keeps the control true                                                                       |
| `reviewTrigger`      | a condition or date, replacing the informal "Revisit if ..." sentence                                              |

Failure conditions: an entry whose edge or cycle no longer exists (kept from today), an expired trigger, a missing field, a widened entry (a cycle with a new member does not match its baseline).

## 6. Fixture design, metrics and overhead plan

All IDs are temporary (proposed). Fixtures are small synthetic source trees built in a temporary directory, the pattern `tests/job-import-graph.test.ts` already uses; no production file and no external code is copied. Each fixture carries a label file that lists the true edges and cycles, so a result is judged against a label and not against another tool's output.

| ID  | Fixture                                                                                 | Label (truth)                          | Existing gates, expected (and where MEASURED)                                                                                                 | Candidate, expected                                           |
| --- | --------------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| F01 | declared lifecycle cycle; missing key; self-dependency; duplicate                       | invalid registry                       | G1 fails (covered by its own tests)                                                                                                           | unchanged                                                     |
| F02 | hidden A to B to C to A source cycle, each hop declared via `consumes`                  | one SCC of size 3, not in the baseline | no gate reports it (STATIC; section 3 shows the single real SCC is invisible)                                                                 | SCC report fails the new unapproved cycle                     |
| F03 | private import through depth-3 relative path, literal dynamic, re-export, and type-only | four undeclared edges                  | static depth-2 fails (MEASURED); depth-3 and dynamic pass (MEASURED); re-export matches the `from` regex (STATIC); type-only matches (STATIC) | all four reported; an unresolvable one reported as unresolved |
| F04 | optional capability consumed, composition-root call, `_shared` port import              | zero violations                        | passes                                                                                                                                        | passes; no artificial dependency added                        |
| F05 | domain code hidden under a `src/lib/<domain>` directory                                 | namespace violation                    | G1 and G4 fail                                                                                                                                | unchanged                                                     |
| F06 | accepted exception, then the same exception with a widened pair or a new cycle member   | narrow passes, widened fails           | pair-level exceptions only; a cycle has no entry shape                                                                                        | narrow passes; every widening mutation fails                  |
| F07 | empty scan set; failed resolve; truncated glob                                          | must not be green                      | partial: `> 10` and `> 50` guards (STATIC)                                                                                                    | each is red or marked incomplete                              |
| F08 | non-literal `import(variable)`; `require`                                               | unknown edge                           | skipped (STATIC)                                                                                                                              | reported as dynamic; fails or marks incomplete                |

Metrics, defined before measuring. Over the labeled fixtures: precision TP / (TP + FP), recall TP / (TP + FN), the count of `unresolved`, and the false-positive burden (alerts a maintainer must dismiss). Because the fixtures are small, the numbers describe the fixtures only; to estimate behavior on the real tree, draw a stratified random sample of real edges per scope (count agreed with the owner), label them by hand, report the estimate with its confidence interval and say plainly that it is a sample. No precision or recall figure exists yet; this document reports none.

Mutation evidence. For each rule: widen or remove it, the named fixture must go red, restore. Operators to run: drop the type-only branch, drop the dynamic branch, truncate the glob, replace a baseline with `true`, widen a pair, widen the SCC baseline, drop the drift guard, return an empty edge set. A rule without a red mutation is untested.

CI overhead. Current cost, MEASURED under the machine limiter: `modules:dag:check` 1 s, `modules:compose:check` 1 s, `modules:routes:check` 1 s, `modules:table-writes:check` 1 s, and the three boundary-related test files (36 tests) 193 ms of test time, 1 s wall; the throwaway analysis also took 1 s. These are single local runs, not a CI distribution. The plan: record the same quantity for the candidate (wall and CPU, repeated runs, same hardware, cold and warm cache) and report the delta; whether a delta is acceptable is the owner's call, no limit is set here.

Gates planned before implementation (the full list the implementation must still pass, per the research document): `modules:dag:check`, `modules:compose:check`, `modules:table-writes:check`, `modules:routes:check`, `modules:composition:inventory:check`, `domain-events:consumers:check`, `family:conformance:check`, the API and AsyncAPI checks, `lint`, `typecheck`, `test`, and the full `check` with exact commands and results recorded. Graphify stays advisory (closed issue #805); no new parser or dependency is admitted.

## 7. Acceptance mapping

| Acceptance bullet                                                                                                | Status after this document                                                                                    |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Synthetic fixtures detect new illegal edges and cycles; legitimate optional dependencies remain valid            | designed (section 6), three baseline behaviors MEASURED by mutation; fixtures are not implemented, so not met |
| No new hidden or unreviewed exception; no blanket ban on direct calls the ADRs allow                             | rule stated (sections 4 and 5); nothing enforces it until P1, P4 and P6 land                                  |
| Report precision and recall on labeled fixtures, mutation tests and CI overhead, non-vacuity; full gates planned | definitions, operators, baseline overhead and gate list written; no candidate measurement exists, so not met  |

Result: the document-level work is done and the implementation-level acceptance is open. The issue therefore stays open.

## 8. Risks of the proposal

A resolver that follows type-only imports will report more edges than G5 does for its own purpose; the two must not be merged into one function with one policy. Counting a literal dynamic import as coupling may flag lazy loads that were intended as optional; each is either declared as a capability or recorded, which is the point. An SCC baseline can become a rubber stamp if it only ever grows; keep a test that fails when the baseline gains a member, as the foundation lists already do.

## 9. Decisions requested from the owner

1. Is the first atomic issue after Gate 9 only P1 plus P4 (see the edges and keep the scan honest), with P2 and P6 following?
2. Should the `src/lib` to `modules` direction be recorded as intended or inventoried as debt (P5)?
3. Must type-only imports stay counted as coupling (current G2 policy), also for the SCC report?
4. Sample size and confidence level for the real-tree precision estimate, and who labels it.
5. Who is the owner role for exceptions and the SCC baseline.
6. The acceptable CI delta, once measured.

## 10. What this document is not

It adds no code, test, fixture file, dependency or gate. The figures in section 3 come from a throwaway script and one set of mutation runs on one commit; they are evidence about this tree today, not a benchmark and not a guarantee about any other state. It claims no compliance and approves no gate. Implementation follows Gate 9, atomic issues, the full repository checks, a changeset where behavior changes, and English and Indonesian documentation.

## Changelog

### 2026-12-01 - v0.1.0

- Specification for #1543: edge-kind vocabulary, verified reading of the eight existing gates, measured reconciliation of declared and actual graphs with three mutation runs, six targeted gaps, exception register shape, fixture design with labels, metrics, mutation operators and overhead plan, acceptance mapping, owner decisions.
