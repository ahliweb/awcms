🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](architecture-scientific-basis.id.md)

# Scientific basis of the AWCMS architecture

- Version: 0.1.0
- Date: 2026-12-12
- Status: REFERENCE. It records the published basis of decisions already taken. It does not take a decision, change one, or supersede any ADR.
- Scope: the foundations actually enforced on `main`, each one re-counted or re-read in the repository rather than copied from another document.
- Evidence snapshot: `main` at commit `7b396344` (2026-12-12). Counts in §3 were produced by the commands quoted beside them.
- Document changeset: first version.

## 1. What this document is, and what it is not

Every rule in this repository was chosen for a reason, and most of those reasons
were published by someone else first. This document maps the rule to the work it
comes from, so that a reader can judge the rule on its merits instead of on its
age in the repository.

Three limits on how to read it, because getting these wrong would make the
document actively harmful:

1. **The ADR is binding; the citation is not.** If this document and an ADR
   disagree, the ADR wins and this document is the thing with the bug. A paper
   cannot authorise a change here — only an ADR can, per
   [`GOVERNANCE.md`](../../GOVERNANCE.md).
2. **A citation is not evidence that the code is right.** It explains the
   intent. Whether the intent holds in this repository is settled by the gate
   named in each row, by tests, and by review — not by the reference.
3. **Agreement with the literature is not claimed where it does not exist.**
   Section 4 lists the places where this repository knowingly does something the
   cited work would not endorse, with the reason. That section is the honest part
   of the document and should be read before §3.

## 2. How the references were verified

Reference lists rot quietly: a plausible author, year and DOI can be wrong in
every detail and still look right. So each entry in §5 carries its own status,
and the status is about what was actually done in preparing this document:

- **verified (search, 2026-12-12)** — the title, authors, venue and year were
  confirmed against the publisher's or the standards body's own listing in this
  session.
- **canonical record, not re-opened** — cited from the standard bibliographic
  record without opening the publisher's page in this session. These are
  long-established works whose details are stable, but the status says plainly
  that no check was made today.

No entry in §5 is claimed to have been read in full while writing this, and no
finding in this repository rests on a reference alone.

## 3. The pillars, and where each one comes from

Each subsection states what the repository actually does, how that was checked,
and the published basis.

### 3.1 A modular monolith, not a distributed system

**What the repo does.** 40 modules under `src/modules/` (41 directories; `_shared` carries no `module.ts` and is not a module), each owning its tables,
routes, jobs and contract fragments, composed in one deployable unit.
Cross-module collaboration goes through capability ports
([ADR-0011](../adr/0011-capability-ports-for-cross-module-collaboration.md)), and
no module writes another's tables — enforced by
`bun run modules:table-writes:check`.

**Basis.** Parnas's criterion for decomposition is information hiding: a module
boundary should hide a decision that is likely to change, not mirror a step in a
flowchart. That is a statement about _coupling_, and it is satisfied without
distributing the system. The microservices literature's own advice points the
same way for a system at this stage: start with the monolith and extract only on
evidence. [ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md) sets
the modular monolith; ADR-0013 §7 (superseded in part, still cited for this)
keeps the evidence bar for extraction.

**Caveat.** Information hiding buys changeability, not independent
deployability or fault isolation. This repository has the first and does not
claim the other two.

### 3.2 Multi-tenant isolation inside one database

**What the repo does.** **276 distinct tables** carry both `ENABLE ROW LEVEL
SECURITY` and `FORCE ROW LEVEL SECURITY` across 401 migrations in `sql/`
(counted with `grep -rhoE 'ALTER TABLE [a-z_."]+ (ENABLE|FORCE) ROW LEVEL
SECURITY' sql/*.sql`, then de-duplicated by table name; both counts come to the
same 276). The tenant is set with `SET LOCAL` inside the transaction after UUID
validation, which is what makes it safe under connection pooling in transaction
mode; `bun run db:tenant-context:check` gates that.

**Basis.** The shared-schema, shared-database tenancy pattern with a
row-filtering predicate is the cheapest of the three classic multi-tenant data
patterns and the one that scales to many small tenants; the trade-off it carries
is that isolation becomes a property of the predicate rather than of the
instance. `FORCE` matters because PostgreSQL exempts a table owner from its own
RLS policies by default, so without it the policy is not the boundary it appears
to be. [ADR-0003](../adr/0003-postgresql-rls-multi-tenant.md).

**Caveat.** With one database, a single missing policy is a cross-tenant defect
rather than a local one. The repository answers that with defence in depth
(`FORCE`, narrow `NOLOGIN` roles without `BYPASSRLS`, a single authorisation
chokepoint) rather than with instance separation, and that is a cost accepted
deliberately, not a gap.

### 3.3 Default-deny, least privilege, fail-safe defaults

**What the repo does.** Every non-public endpoint denies unless a permission is
positively granted; ABAC denials win over grants; one chokepoint evaluates
suspension, entitlement, platform scope, delegated access, MFA enrolment, ABAC
and separation of duties before any permission read (`bun run
access:chokepoint:check`). Every `SECURITY DEFINER` function fixes its
`search_path` (`bun run db:function-search-path:check`).

**Basis.** Saltzer and Schroeder's design principles, in particular _fail-safe
defaults_ (base access decisions on permission, not exclusion), _least
privilege_, _complete mediation_ (every access checked, through one mechanism)
and _economy of mechanism_. The chokepoint is complete mediation; the fixed
`search_path` is the same principle applied to name resolution, where the
attacker's lever is a shadowing object rather than a missing check.
[ADR-0004](../adr/0004-rbac-abac-default-deny.md).

### 3.4 RBAC first, then ABAC on top

**What the repo does.** Roles carry permissions; a dynamic ABAC evaluator adds
attribute conditions with deny precedence and a cache
([ADR-0033](../adr/0033-abac-dynamic-policy-evaluator.md)).

**Basis.** The RBAC model gives roles as the unit of administration and is the
reason permissions are not granted to users one by one. ABAC answers what RBAC
cannot express — decisions that depend on the record, the time or the
relationship — and NIST's own guidance pairs the two rather than replacing one
with the other. Deny precedence is the fail-safe default of §3.3 restated for
policy composition.

**Caveat.** NIST's guidance is also explicit that ABAC's flexibility costs
auditability: a policy set can become hard to reason about. This repository has
no machine-checked proof of its policy set; it has tests, a decision log and a
permissions-enforcement gate. That is mitigation, not proof.

### 3.5 Separation of duties and well-formed transactions

**What the repo does.** A separation-of-duties registry, gated by `bun run
identity-access:sod-registry:check`, keeps the actor who prepares an action
distinct from the one who approves it for the registered cases. Posted
accounting data is immutable and corrected only by a new entry
([ADR-0005](../adr/0005-soft-delete-and-immutability.md)).

**Basis.** Clark and Wilson's commercial integrity model, whose two mechanisms
are _well-formed transactions_ (data changes only through procedures that
preserve its invariants) and _separation of duty_ (no single person can both
initiate and certify). This is the model that matches a back-office or ERP
system, where the threat is an authorised insider making an unauthorised change,
rather than the military confidentiality models.

**Caveat.** Separation of duties holds for the cases in the registry, not
globally. The registry is the scope statement; a case that is not in it is not
covered, and the gate checks the registry's integrity rather than its
completeness.

### 3.6 Append-only history, and why money is not a float

**What the repo does.** Posted records are immutable; ledgers are append-only
with `SELECT`+`INSERT` pinned and `UPDATE`/`DELETE`/`TRUNCATE` revoked; money is
`bigint`, a rational, or `numeric`, never a binary float.

**Basis.** The correction-by-new-entry rule is double-entry bookkeeping's own
audit property, long predating computing, and the transaction-processing
literature's treatment of durable logs says the same thing for the same reason:
a history you can rewrite is not evidence. Binary floating point is excluded
because decimal fractions such as 0.1 have no exact binary representation, so
repeated addition of currency accumulates error — the IEEE 754 arithmetic is
correct, but it is the wrong arithmetic for money.

### 3.7 Transactional outbox and idempotency, not distributed transactions

**What the repo does.** External effects are written to an outbox in the same
transaction as the state change, then claimed by a worker with `FOR UPDATE SKIP
LOCKED`, a lease, backoff and a dead-letter path. High-risk mutations require an
idempotency key. [ADR-0006](../adr/0006-offline-first-sync-outbox.md),
[ADR-0074](../adr/0074-push-delivery-is-a-second-outbox.md),
[ADR-0077](../adr/0077-one-outbox-sync-pull-reads-domain-events.md).

**Basis.** Helland's argument that an application spanning more than one scope of
serialisability cannot have distributed transactions and must instead be built
from _at-least-once messages plus idempotent handlers_; Sagas for long-running
work compensated by further transactions rather than rolled back; the messaging
patterns literature for the outbox and dead-letter shapes themselves.

**Caveat.** This gives at-least-once delivery, not exactly-once. Exactly-once is
not achievable here and is not claimed anywhere in the repository; what makes it
_behave_ as if it were is the idempotency key, so a handler that silently loses
idempotency turns a theoretical caveat into a duplicate posting.

### 3.8 Online-first, with offline as resilience

**What the repo does.** Online is the primary path; offline and LAN operation
are a resilience mode
([ADR-0035](../adr/0035-awcms-online-first-erp-saas-superset-repositioning.md),
refining [ADR-0034](../adr/0034-awcms-family-direct-use-templates-and-derived-pathway-removal.md)).
Sync conflicts are recorded in a conflicts table for resolution, with the
resolution audited.

**Basis.** The CAP theorem as formalised by Gilbert and Lynch: under a network
partition a system chooses consistency or availability, and the choice is a
design decision rather than a quality. PACELC adds the part that matters more in
normal operation — even with no partition, there is a latency/consistency
trade-off. The CALM theorem sharpens when coordination can be avoided at all:
monotone computations need none.

**Caveat, and this one is important.** The repository does **not** implement
conflict-free replicated data types. ADR-0006 is named "offline-first", which
reads as a stronger claim than the code makes: conflicts are detected and
queued for resolution, not merged automatically with a proven convergence
property. CRDTs are cited here as the standard against which that gap is
measured, not as something implemented.

### 3.9 Contract-first API and events

**What the repo does.** OpenAPI for REST and AsyncAPI for domain events, owned
per module, composed into a deterministic bundle, and kept in sync by gates
(`bun run api:spec:check` among others). Contracts, package and module
descriptors are versioned independently
([ADR-0008](../adr/0008-independent-contract-and-module-versioning.md),
[ADR-0026](../adr/0026-modular-openapi-ownership-and-composition.md)).

**Basis.** The uniform-interface and self-descriptive-message constraints of
REST as originally defined; independent versioning follows from treating the
contract, not the deployable, as the unit of compatibility.

### 3.10 Zero trust, and the network as no evidence at all

**What the repo does.** No request is trusted for being internal; provider calls
go through an SSRF-safe fetch that strips credential headers across origins;
webhook signatures are verified over raw bytes with timing-safe comparison, and
the tenant comes from the stored token rather than the payload.

**Basis.** NIST's zero trust architecture: trust is never granted by network
location, and every request is authenticated and authorised on its own. Deriving
the tenant from the stored token rather than the message is the same principle
at the data layer: the payload is an assertion by the caller, not a fact.

### 3.11 Authentication primitives, by standard rather than by invention

**What the repo does.** Passkeys via WebAuthn with a CBOR subset and an
algorithm allow-list (ES256, EdDSA, RS256); OAuth/OIDC with PKCE S256, nonce,
single-use hashed state bound to the tenant; password hashing with Argon2id;
256-bit opaque session tokens stored only as a namespaced SHA-256.

**Basis.** The W3C WebAuthn recommendation; PKCE (RFC 7636) against
authorisation-code interception; the OAuth 2.0 Security Best Current Practice
(RFC 9700, BCP 240, January 2025 — which updates RFCs 6749, 6750 and 6819 and
deprecates several modes as insecure); Argon2 (RFC 9106) as a memory-hard
function, chosen so that an attacker's advantage in parallel hardware is bounded
by memory rather than by arithmetic.

**Caveat.** The repository pins the verifier to the algorithms it has measured
and refuses the rest; that is deliberate, and it means a new algorithm is a code
change rather than a configuration one. Since item 8 of #1608 these tests also
run on the declared Bun floor, so the claim "the floor can verify a passkey" is
checked on every pull request instead of assumed.

### 3.12 Performance: tail latency, and honesty about load tests

**What the repo does.** Per-input worst-case bounds are asserted as maximum and
p99 rather than mean (`tests/webauthn-gate-hardening.test.ts`). The repository's
ephemeral load test is labelled _indicative_ and establishes no accepted
baseline; `docs/awcms/load-testing.md` records that explicitly.

**Basis.** Dean and Barroso's account of tail latency: at scale the mean hides
the behaviour that users experience, because a request that fans out waits for
its slowest component, so the tail becomes the service. Schroeder, Wierman and
Harchol-Balter's result is the reason the load test is only indicative — open
and closed workload models produce _vastly_ different behaviour, and a closed
harness (fixed virtual users) cannot be read as an open-world capacity
statement. Little's law bounds what any such measurement can mean.

**Caveat.** The p99 figures in this repository are unit-test bounds on one
machine, not production service levels. They prove a regression gate, not a
capacity claim, and §4 keeps that distinction.

### 3.13 Supply chain: the build as evidence

**What the repo does.** Every workflow `uses:` is pinned to a 40-character
commit SHA — verified by matching all `uses:` references and finding no
tag-shaped exception at this commit. The runtime image is distroless, pinned by
digest, and runs as non-root. Releases carry two CycloneDX SBOMs, keyless
signatures and build provenance attestation; dependency lifecycle scripts do not
run by default.

**Basis.** The supply-chain integrity literature and its practice: provenance
attestation for _how_ an artefact was built, a transparency-log-backed signing
model so a signature can be verified without the signer's long-lived key, and a
machine-readable bill of materials so that what is inside an artefact is a
queryable fact. Pinning by digest rather than tag is the mutable-reference
problem: a tag is a name, and names can be moved.

### 3.14 The gates are fitness functions

**What the repo does.** 80 `*:check` scripts (counted in `package.json`) run in
one `bun run check` chain, covering contracts, access control, tenancy, data
lifecycle, docs, licences and more. Several police the _consistency_ of the
repository rather than its behaviour — that every `ci.yml` step is mirrored in
the local runner, that a workflow names no test file that is not database-gated,
that documentation does not describe a state the code has left.

**Basis.** The architecture-fitness-function idea: an architectural
characteristic is only maintained if something executable measures it, because
intent decays and review attention is finite. The repository's consistency gates
are that idea applied to its own documentation, which is why
[ADR-0062](../adr/0062-skills-are-gated-against-the-code-they-describe.md) gates
the skills against the code they describe.

### 3.15 Decisions are recorded, not remembered

**What the repo does.** 192 ADRs in `docs/adr/`, each immutable once accepted
and superseded only by a later ADR.

**Basis.** Nygard's architecture decision record: record the decision with its
context and consequences at the time it is made, because the context is what a
later reader needs and is exactly what is lost first. Immutability plus
supersession is the §3.6 append-only rule applied to governance.

## 4. Where this repository departs from the cited work

Listed so that no reader has to discover them by being misled first.

- **"Offline-first" names more than the code does.** See §3.8. Conflicts are
  queued and resolved with an audit trail; there is no CRDT and no automatic
  convergence proof. ADR-0006's title is historical.
- **Exactly-once is not delivered, and is not claimed.** At-least-once plus
  idempotency keys (§3.7). The guarantee lives in the handlers.
- **The load test is not a benchmark.** No accepted baseline exists, the harness
  is closed-loop, and the published figures are indicative (§3.12). Capacity
  questions are open research issues, not settled numbers.
- **p99 in tests is not a service level.** It is a per-input regression bound on
  one machine (§3.12).
- **ABAC is not formally verified.** Tests, a decision log and gates, not a
  proof (§3.4).
- **Separation of duties is registry-scoped, not global.** The registry defines
  the covered set (§3.5).
- **One database, so isolation is a predicate.** Accepted with defence in depth
  rather than per-tenant instances (§3.2).
- **A modular monolith gives changeability only.** Not independent
  deployability, not fault isolation (§3.1).
- **Security research in this repository is point-in-time.** The 2026-12-11
  review is a snapshot whose follow-ups are tracked as issues; it is not a
  continuous assurance claim. See
  [`../research/security-performance-review-2026-12-11.md`](../research/security-performance-review-2026-12-11.md).

## 5. Bibliography

Status values are defined in §2. Where a work has no DOI, the venue's own
listing is the record.

| Reference                                                                                                                                                        | Basis for                                     | Status                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Saltzer, J. H. and Schroeder, M. D. (1975), The Protection of Information in Computer Systems, Proceedings of the IEEE 63(9):1278–1308                           | §3.3, §3.10                                   | canonical record, not re-opened                                                               |
| Parnas, D. L. (1972), On the Criteria To Be Used in Decomposing Systems into Modules, CACM 15(12):1053–1058                                                      | §3.1                                          | canonical record, not re-opened                                                               |
| Conway, M. E. (1968), How Do Committees Invent?, Datamation 14(4):28–31                                                                                          | §3.1                                          | canonical record, not re-opened                                                               |
| Clark, D. D. and Wilson, D. R. (1987), A Comparison of Commercial and Military Computer Security Policies, IEEE Symposium on Security and Privacy                | §3.5                                          | canonical record, not re-opened                                                               |
| Ferraiolo, D. F. and Kuhn, D. R. (1992), Role-Based Access Controls, 15th National Computer Security Conference                                                  | §3.4                                          | canonical record, not re-opened                                                               |
| Sandhu, R., Coyne, E. J., Feinstein, H. L. and Youman, C. E. (1996), Role-Based Access Control Models, IEEE Computer 29(2):38–47                                 | §3.4                                          | canonical record, not re-opened                                                               |
| Hu, V. C. et al. (2014), NIST SP 800-162, Guide to Attribute Based Access Control (ABAC) Definition and Considerations                                           | §3.4                                          | canonical record, not re-opened                                                               |
| Rose, S. et al. (2020), NIST SP 800-207, Zero Trust Architecture                                                                                                 | §3.10                                         | canonical record, not re-opened                                                               |
| Gilbert, S. and Lynch, N. (2002), Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services, ACM SIGACT News 33(2):51–59 | §3.8                                          | canonical record, not re-opened                                                               |
| Abadi, D. (2012), Consistency Tradeoffs in Modern Distributed Database System Design (PACELC), IEEE Computer 45(2):37–42                                         | §3.8                                          | canonical record, not re-opened                                                               |
| Hellerstein, J. M. and Alvaro, P. (2020), Keeping CALM: When Distributed Consistency Is Easy, CACM 63(9); <https://doi.org/10.1145/3369736>                      | §3.8                                          | verified (search, 2026-12-12)                                                                 |
| Shapiro, M., Preguiça, N., Baquero, C. and Zawirski, M. (2011), Conflict-Free Replicated Data Types, SSS 2011                                                    | §3.8 (as the standard not implemented)        | canonical record, not re-opened                                                               |
| Helland, P. (2007), Life beyond Distributed Transactions: an Apostate's Opinion, CIDR                                                                            | §3.7                                          | canonical record, not re-opened                                                               |
| Garcia-Molina, H. and Salem, K. (1987), Sagas, ACM SIGMOD                                                                                                        | §3.7                                          | canonical record, not re-opened                                                               |
| Hohpe, G. and Woolf, B. (2003), Enterprise Integration Patterns, Addison-Wesley                                                                                  | §3.7                                          | canonical record, not re-opened                                                               |
| Gray, J. and Reuter, A. (1993), Transaction Processing: Concepts and Techniques, Morgan Kaufmann                                                                 | §3.6                                          | canonical record, not re-opened                                                               |
| Lamport, L. (1978), Time, Clocks, and the Ordering of Events in a Distributed System, CACM 21(7):558–565                                                         | §3.7, §3.8                                    | canonical record, not re-opened                                                               |
| Fielding, R. T. (2000), Architectural Styles and the Design of Network-based Software Architectures, PhD dissertation, UC Irvine                                 | §3.9                                          | canonical record, not re-opened                                                               |
| Dean, J. and Barroso, L. A. (2013), The Tail at Scale, CACM 56:74–80                                                                                             | §3.12                                         | verified (search, 2026-12-12); venue, volume and pages confirmed, no DOI found in that search |
| Schroeder, B., Wierman, A. and Harchol-Balter, M. (2006), Open Versus Closed: A Cautionary Tale, USENIX NSDI '06, pp. 239–252                                    | §3.12                                         | verified (search, 2026-12-12)                                                                 |
| Little, J. D. C. (1961), A Proof for the Queuing Formula L = λW, Operations Research 9(3):383–387                                                                | §3.12                                         | canonical record, not re-opened                                                               |
| IETF RFC 9700 (2025), Best Current Practice for OAuth 2.0 Security (BCP 240)                                                                                     | §3.11                                         | verified (search, 2026-12-12); January 2025, updates RFC 6749/6750/6819                       |
| IETF RFC 7636 (2015), Proof Key for Code Exchange by OAuth Public Clients                                                                                        | §3.11                                         | canonical record, not re-opened                                                               |
| IETF RFC 9106 (2021), Argon2 Memory-Hard Function for Password Hashing and Proof-of-Work Applications                                                            | §3.11                                         | canonical record, not re-opened                                                               |
| W3C, Web Authentication: An API for accessing Public Key Credentials                                                                                             | §3.11                                         | canonical record, not re-opened                                                               |
| IEEE 754, Standard for Floating-Point Arithmetic                                                                                                                 | §3.6 (as the arithmetic deliberately avoided) | canonical record, not re-opened                                                               |
| Chong, F., Carraro, G. and Wolter, R. (2006), Multi-Tenant Data Architecture, Microsoft Developer Network                                                        | §3.2                                          | canonical record, not re-opened                                                               |
| Nygard, M. (2011), Documenting Architecture Decisions                                                                                                            | §3.15                                         | canonical record, not re-opened                                                               |
| Nygard, M. (2018), Release It!, 2nd ed., Pragmatic Bookshelf                                                                                                     | §3.14, resilience patterns                    | canonical record, not re-opened                                                               |
| Ford, N., Parsons, R. and Kua, P. (2017), Building Evolutionary Architectures, O'Reilly                                                                          | §3.14                                         | canonical record, not re-opened                                                               |
| Evans, E. (2003), Domain-Driven Design, Addison-Wesley                                                                                                           | §3.1, module boundaries                       | canonical record, not re-opened                                                               |
| Kleppmann, M. (2017), Designing Data-Intensive Applications, O'Reilly                                                                                            | §3.7, §3.8                                    | canonical record, not re-opened                                                               |
| Bass, L., Clements, P. and Kazman, R. (2021), Software Architecture in Practice, 4th ed., Addison-Wesley                                                         | §3.1, quality attributes                      | canonical record, not re-opened                                                               |

## 6. Related documents in this repository

- [`../ARCHITECTURE.md`](../ARCHITECTURE.md) — what is in the code now, and the remaining gaps.
- [`../adr/README.md`](../adr/README.md) — the binding decisions.
- [`modular-architecture-fitness-research.md`](modular-architecture-fitness-research.md) — the extraction-evidence question for §3.1, with its own bibliography.
- [`20_threat_model_security_architecture.md`](20_threat_model_security_architecture.md) — the threat model behind §3.3 and §3.10.
- [`../research/security-performance-review-2026-12-11.md`](../research/security-performance-review-2026-12-11.md) — the point-in-time review and its follow-up issues.

## Changelog

### 2026-12-12 - v0.1.0

- First version. Maps the enforced architectural rules on `main` at `7b396344` to their published basis, with per-reference verification status (§2, §5) and an explicit list of departures from the cited work (§4). Counts in §3 were re-derived from the repository rather than copied from other documents.
