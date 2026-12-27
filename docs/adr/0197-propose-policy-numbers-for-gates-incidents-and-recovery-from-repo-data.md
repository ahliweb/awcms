🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.id.md)

# ADR-0197 — The policy numbers for gates, incidents and recovery, proposed from repo data and approved by the owner

- **Status:** Accepted. **Approved 2026-12-21**, every row as proposed (see §Approval). RTO is **provisional** until the first production restore drill measures it.
- **Date:** 2026-12-21
- **Decision maker:** ahliweb (owner), decided 2026-12-21 through the standard choice dialog, per group of rows.
- **Amended:** 2026-12-27 by [ADR-0201](0201-the-project-reads-the-applicable-law-itself-and-payroll-records-are-kept-until-ten-years-after-the-employment-ends.md), see the amendment at the end.
- **Related:** [ADR-0196](0196-awcms-is-declared-a-high-approval-area-closing-the-open-item-of-adr-0195-section-5.md) (High Approval Area, closed; not reopened here), [ADR-0195](0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md) §6 (the numbers that "stay not yet set by the owner"), [ADR-0083](0083-this-template-deploys-to-one-environment.md) (one environment, no staging), [`docs/awcms/alur-pengembangan.md`](../awcms/alur-pengembangan.md) (gap table, §9, §15), [`restore-drill.md`](../awcms/restore-drill.md), [`release-process.md`](../awcms/release-process.md), [`production-preflight-runbook.md`](../awcms/production-preflight-runbook.md), [`observability-metrics.md`](../awcms/observability-metrics.md), [`incident-postmortem.md`](../awcms/incident-postmortem.md), [`templates/gate-record.md`](../awcms/templates/gate-record.md), [`SECURITY.md`](../../SECURITY.md).

**Docs and governance only.** This ADR adds no code, migration, route, dependency or check. It records the numbers and the same pull request writes them into the flow, templates and runbooks listed under each number. **The numbers apply from the merge of this pull request; the ASVS level, any legal deadline and the RTO as a measured value stay open.**

## Context

ADR-0195 §6 deliberately left several numbers unset and wrote "not yet set by the owner" in the places that need them, because inventing a number is worse than a visible gap. The owner has now asked for a proposal built from what the repo can actually show, so the choice is an informed yes or no and not a blank.

Each number below is labelled with how it is known:

- **Measured in the repo:** a file, a schedule or a result that exists. The citation is a file, and a figure is only as good as the run it came from.
- **Proposal:** a value chosen here. Where the repo has no data, the entry says **"no data in the repo; proposal based on common practice, the owner must confirm"**. Such a value is a starting point to accept, change or reject.
- **Needs legal counsel:** a deadline or retention that a law could set. This ADR names no statute and no number for those.

Facts the proposals rest on, all found on `main` on 2026-12-21:

- Backups run daily at 02:00 and are copied off-site at 02:15 (`deploy/cron/awcms.crontab` lines 216 and 221); the restore drill runs weekly on Sunday at 03:00 (line 229). Dump retention defaults to **14 days** (`BACKUP_RETENTION_DAYS`, `deploy/backup/backup-postgres.sh` lines 73 and 100). No WAL is archived (`restore-drill.md` §3).
- The only measured restore time is **LOCAL and synthetic**: 7.0 to 8.2 s for 278 tables and 3 to 12 thousand rows, dominated by the schema (`restore-drill.md` §4, run of 23 Nov 2026). There is **no production drill result** in the repo (§4 and §7 of that file say so), and no rollback drill record.
- The dependency gate blocks `high` and `critical` advisories and its exception ledger is empty (`scripts/dependency-audit-check.ts` line 84, `scripts/dependency-audit-exceptions.ts` line 59). The SAST gate fails on any new `ERROR` outside a shrink-only baseline (`SECURITY.md` §Baseline Security Controls, `tools/ci/sast/baseline.json`). Gitleaks runs over every change's commit range (`.github/workflows/keamanan.yml`).
- `SECURITY.md` §Target Response Times already promises, for reports: acknowledge in 3 business days, initial severity in 7 business days, a fix or mitigation plan within **30 days for high or critical**, disclosure after the fix or 90 days.
- Initial SLOs: availability 99.9% over a rolling 28 days, p95 below 500 ms on interactive routes (`observability-metrics.md` §Initial SLI/SLOs), explicitly "initial targets, not a contractual commitment".
- Post-release review is written **within one working week** of deploy (`post-release-reviews.md`, `release-process.md` §After a release).
- Release cadence from `git tag`: 33 tags between 2026-07 and 2026-11, in bursts (three on 2026-10-20) and with gaps; the latest, v10.12.0, is dated 2026-11-19, 32 days before this ADR, with 593 commits on `main` since.
- Gate records live as comments on GitHub issues bound to an artifact SHA (`CONTRIBUTING.md` §Issue gerbang dan jalur darurat); the per-apply evidence is kept with the apply (`production-preflight-runbook.md` §Evidence retention).

## Decision

**The owner approved the following values as proposed.** The numbers are grouped as the owner listed them, plus the point that the ASVS target level, also unset in ADR-0195 §6, is **not** proposed here because it needs a risk judgement the repo has no data for (§7).

### Summary

| #   | Number                                 | Proposed value                                                                | Known from           |
| --- | -------------------------------------- | ----------------------------------------------------------------------------- | -------------------- |
| a1  | What blocks a release                  | any Critical or High finding without a named risk acceptor and a deadline     | measured and propose |
| a2  | Remediation deadline                   | Critical 7 days, High 30 days, Medium 90 days, Low best effort                | partly measured      |
| a3  | Maximum validity of a risk acceptance  | 90 days, then re-accepted or fixed                                            | proposal             |
| b1  | RPO                                    | 24 hours (daily backup), 48 hours as the hard floor if one night fails        | measured and propose |
| b2  | RTO                                    | 4 hours, production                                                           | no repo data         |
| c1  | Maximum age of a restore result        | 14 days                                                                       | measured and propose |
| c2  | Maximum age of a rollback drill record | same SHA as the release (already required) and at most 30 days before gate 15 | proposal             |
| d1  | After-the-fact human review, emergency | 2 business days after the merge                                               | no repo data         |
| d2  | Post-mortem deadline                   | 5 business days (SEV-1) or 10 business days (SEV-2) after the incident ends   | partly measured      |
| e   | Retention of gate and drill records    | at least 24 months from the release; issues are not deleted                   | no repo data         |
| f   | "Same session" for the `self-review`   | one agent conversation plus its sub-agents, and a different one to approve    | proposal             |

### a. Scan thresholds

**a1. What blocks.** A Critical or High finding from the dependency audit, the SAST gate or a secret scan **without a named risk acceptor and a deadline** blocks gate 15 (and, in the pull request, the check that already blocks). A secret finding is never accepted: the secret is rotated, then the finding is closed.

- **Basis (measured):** the dependency gate already blocks `high`/`critical` (`scripts/dependency-audit-check.ts:84`); the SAST gate already fails on new `ERROR` (`SECURITY.md`); the ledger is empty (`scripts/dependency-audit-exceptions.ts:59`), so the rule codifies today's behaviour and adds the named acceptor, which the gate-record template already has a table for. Treating a leaked secret as non-acceptable is a **proposal**.
- **Too strict:** Medium findings in transitive dependencies would be dragged in; the proposal avoids this by keeping Medium out of the block. **Too lax:** a High finding could ship with a name and a date but no fix.

**a2. Remediation deadline per level.** Critical **7 days**, High **30 days**, Medium **90 days**, Low best effort, counted from the day the finding is first seen on `main` or in a release candidate.

- **Basis:** High 30 days is **measured**: it is the "fix or mitigation plan within 30 days for high or critical" of `SECURITY.md`, applied here to the fix and not only to the plan. Critical 7 days, Medium 90 days: **no data in the repo; proposal based on common practice, the owner must confirm.**
- **Too strict:** a 7-day Critical with an upstream that has not patched forces a risk acceptance (a3) each time. **Too lax:** a long Critical window leaves a known exploit open.

**a3. Maximum validity of a risk acceptance.** **90 days**, after which the acceptance is re-decided or the finding is fixed. An acceptance names a human account, never an agent.

- **Basis:** the exception ledger requires an owner and a `reviewDate` per entry but fixes no interval (`scripts/dependency-audit-exceptions.ts` header). 90 days is a **proposal** with no repo data.
- **Too strict:** quarterly re-decisions on stable accepted items are overhead. **Too lax:** a "temporary" acceptance becomes permanent by accident, which the ledger header warns about.

**Applied in:** `docs/awcms/alur-pengembangan.md` (§15 evidence group A, gap table), `docs/awcms/release-process.md` (§Before a release: gate-15 evidence), `docs/awcms/templates/gate-record.md` (findings accepted knowingly), `SECURITY.md` only if the owner wants the 30 days for the fix and not the plan, plus the Indonesian mirrors.

### b. RPO and RTO of the product

**b1. RPO: 24 hours.** The data lost in the worst normal case is the time since the last good daily backup. The real worst case is **48 hours** if one night's backup or its off-site copy fails and is not noticed before the next one; the target is 24, the alert condition is a missed night.

- **Basis (measured):** backup daily 02:00 and off-site 02:15 (`deploy/cron/awcms.crontab:216,221`); no WAL archiving (`restore-drill.md` §3: "which this deployment does not run"). `restore-drill.md` already says RPO "follows from the schedule the operator runs". The target of 24 h is therefore what the schedule already delivers, written as a promise.
- **Too strict** (for example 1 hour): not reachable without WAL archiving and a PITR procedure, which the repo does not have; adopting it would make the gate fail permanently. **Too lax:** a business day of lost transactions is a large number for a system that handles bookings and, in derived apps, ledgers.

**b2. RTO: 4 hours,** from the decision to restore until the application serves traffic again with the post-restore steps of `deploy/backup/README.md` done.

- **Basis: no data in the repo for production; proposal based on common practice, the owner must confirm.** The only measurement is LOCAL (7 to 8 s for the data restore, `restore-drill.md` §4) and is explicitly not a production figure; it shows the restore step is small next to the human and infrastructure steps (decide, provision, decrypt, repoint, verify). 4 hours is for those, not for `pg_restore`.
- **Too strict:** a 15-minute RTO would need a standby that does not exist. **Too lax:** a day of downtime for a system with a 99.9% availability SLO (about 40 minutes of error budget per 28 days) makes the SLO meaningless after one incident.
- **A real production drill (`restore-drill.md` §5) is the thing that turns b2 from a proposal into a measured number;** until it is run, b2 stays unmeasured whichever value is chosen.

**Applied in:** `docs/awcms/restore-drill.md` (§3 table row, §7), `docs/awcms/alur-pengembangan.md` (§15 evidence group C, §17 window, gap table), `docs/awcms/production-preflight-runbook.md`, `docs/awcms/templates/gate-record.md`, `deploy/backup/README.md` only for wording, plus mirrors. **Not changed:** the cron schedule; a different RPO needs its own ADR and an engineering change.

### c. Maximum age of drill records

**c1. Restore result: 14 days.** The restore drill result attached to gate 15 must be at most 14 days old on the day the gate is decided.

- **Basis (measured):** the unattended drill runs weekly (`deploy/cron/awcms.crontab:229`); 14 days is two missed runs, which is the point at which the silence itself is the finding. The 14 itself is a **proposal**.
- **Too strict** (7 days): one skipped Sunday blocks a release. **Too lax** (90 days): a restore that was green after a schema change months ago says nothing about the schema now (the drill shows the restore cost is schema-dominated).

**c2. Rollback drill record:** the record must already be on **the same version or SHA as the release** (`production-preflight-runbook.md` §Rollback drill record), and in addition **at most 30 days old** at gate 15. The second condition rarely binds, because the same-SHA rule forces a fresh drill per release.

- **Basis:** the same-SHA rule is **measured** (it exists). The 30 days comes from the cadence: the latest tag is 32 days old (v10.12.0, 2026-11-19), so after a quiet month the cap forces a fresh drill instead of reusing an old one; the 30 is a **proposal** and a deliberate bias toward re-drilling.
- **Too strict:** none in practice. **Too lax:** an old record on an unchanged SHA ignores a changed environment.

**Applied in:** `docs/awcms/alur-pengembangan.md` (§15 groups B and C, gap table), `docs/awcms/restore-drill.md` (§3 table), `docs/awcms/production-preflight-runbook.md` (§Rollback drill record), `docs/awcms/templates/gate-record.md`, mirrors.

### d. Deadlines on the emergency path

**d1. After-the-fact human review: 2 business days** after the emergency merge, recorded on the incident issue (who, when, result). A sole owner marks it `self-review`.

- **Basis: no data in the repo; proposal based on common practice, the owner must confirm.** The nearest repo figure is the one-working-week of post-release review, which is too slow for a diff that went in without its normal review.
- **Too strict:** the sole owner on leave misses it, then the exception is the rule. **Too lax:** an unreviewed emergency diff lives on `main` through the next release.

**d2. Post-mortem deadline:** **5 business days** after the incident is resolved for SEV-1, **10 business days** for SEV-2; SEV-3 optional and untimed (it already is, in `incident-postmortem.md` §2).

- **Basis (partly measured):** `post-release-reviews.md` already sets "within one working week" for the review of a release, and a SEV-1 is the case where memory of the timeline fades fastest, so it takes the same week. The 10 days for SEV-2 is a **proposal**.
- **Too strict:** a rushed post-mortem blames a person, which the standard forbids. **Too lax:** the actions are never opened as issues.

**Legal deadlines are not here.** A deadline to notify an authority or data subjects after a personal-data breach is **not proposed and not invented**: **needs legal counsel.** The post-mortem deadline above is an engineering deadline and implies nothing about any legal one.

**Applied in:** `docs/awcms/alur-pengembangan.md` (§9, emergency path items 4 and 5, gap table), `docs/awcms/incident-postmortem.md` (header "Numbers", §5 item 3), `docs/awcms/templates/gate-record.md`, `CONTRIBUTING.md` (§Issue gerbang dan jalur darurat), mirrors.

### e. Retention of gate records

**e. At least 24 months from the release date,** and a gate or incident issue is **not deleted** before that. In practice they stay as long as the repository does.

- **Basis: no data in the repo; proposal based on common practice, the owner must confirm.** What exists today is: gate records are issue comments (kept indefinitely by GitHub unless someone deletes them), and backup dumps are pruned at 14 days (`backup-postgres.sh:100`), which is a different thing. The per-apply evidence "kept with the rest" has no length (`production-preflight-runbook.md` §Evidence retention).
- **Too strict** (never delete): no cost, GitHub keeps them. **Too lax** (a few months): the evidence is gone before the next audit asks for it.
- **Needs legal counsel:** any retention that a tax, payroll or personal-data law requires for the business data the derived applications hold (`data-lifecycle.md` lines 18 to 27 already warn that those are far longer than 24 months). This number covers **our own gate evidence only** and says nothing about customer data.

**Applied in:** `docs/awcms/alur-pengembangan.md` (§15 item 4, gap table), `docs/awcms/templates/gate-record.md` (item 5), `docs/awcms/production-preflight-runbook.md` (§Evidence retention), `docs/awcms/incident-postmortem.md` (§5 item 3), mirrors.

### f. What counts as the "same session" for `self-review`

The rule to define: a sole owner may not approve a record in the same session in which the artifact was written. **Proposal:**

1. A **session** is one agent conversation (one transcript, one session identifier) **together with every sub-agent it started**. A new conversation is a new session, even on the same day and the same machine.
2. A `self-review` approval is valid only when it is written by the **owner's own account, as a human action** on GitHub (comment, review or label), and the transcript that **wrote the artifact** is not the one that **prepared the record**; the approver reads the diff and the evidence in the record, not the agent's summary.
3. For **gate 15** only, the approval is also **not earlier than the next calendar day** after the last commit of the artifact's SHA, so the owner decides on a rested reading and not in the same sitting. Gate 9 has no such wait. The emergency path is exempt (its review is the after-the-fact one in d1).

- **Basis: no data in the repo; proposal based on common practice, the owner must confirm.** The "not the same session" principle is **measured** (it exists in the flow §15 and `gate-record.md`); the definition and the one-day wait are chosen here.
- **Too strict:** the one-day wait slows a release by a day, which is the point; the emergency path is exempt for that reason. **Too lax:** with no definition, "another conversation opened a minute later" would pass.

**Applied in:** `docs/awcms/alur-pengembangan.md` (§15 item 2, gap table), `docs/awcms/templates/gate-record.md` (item 2), `CONTRIBUTING.md` if it repeats the rule, mirrors.

### 7. What this ADR leaves open

- The **target ASVS level** (ADR-0195 §6): not proposed, because a level is a risk judgement about the data classes the system holds; the repo has the controls but no statement of the stake. The owner decides it separately.
- **Whether `awcms` is a High Approval Area** (ADR-0195 §5): closed by ADR-0196 (Accepted); it does not depend on these numbers and is not reopened here.
- **A staging-based SLO source** stays out (ADR-0083).

## Approval

**Approved 2026-12-21** by the owner through the standard choice dialog, per group, every option "approve as proposed":

1. Scanning and risk acceptance (a1 to a3): approved as proposed.
2. RPO and RTO (b1, b2): approved; **RTO 4 hours is marked "(provisional)" until the first production restore drill measures it** (no production data exists today). It is written "RTO (provisional)" wherever it appears.
3. Age and retention (c1, c2, e): approved as proposed. The 24 months of e is **not a legal claim**; statutory retention still waits for legal counsel.
4. Emergency path and self-review (d1, d2, f): approved as proposed. A statutory deadline for personal-data breaches stays **unset** (needs legal counsel).

Still open: the **target ASVS level** and **any legal deadline**. The sections below keep their "proposed" wording as the reasoning record; the values are now in force.

## Consequences

- **Positive:** the owner decided on named values with their basis, the cost of being too strict or too lax, and the files that move; "measured in the repo" is kept apart from "proposal"; and the legal items are marked, not guessed.
- **Negative / trade-off:** the RTO and the restore times rest on no production measurement, so RTO is provisional; the 24 months of e is an operational value, not a legal one.
- **Neutral:** no code, script or check changes; the flow moves to v2.1.2.

## Alternatives considered

1. **Write the numbers straight into the flow and the templates.** Rejected: the owner decided they are not in force until approved, and a number in a template reads as already decided.
2. **Leave the gaps open indefinitely.** Rejected: a gate that cannot say what blocks is decided by feeling, which is the failure ADR-0195 set out to fix.
3. **Copy the numbers of another project or standard.** Rejected: they would not be drawn from this repo's schedule, tooling or cadence, and could not be defended here.
4. **Fix RPO at one hour.** Rejected: not reachable with a daily dump and no WAL archiving (b1); it would need its own engineering decision first.

## References

- [`deploy/cron/awcms.crontab`](../../deploy/cron/awcms.crontab), [`deploy/backup/backup-postgres.sh`](../../deploy/backup/backup-postgres.sh), [`deploy/backup/README.md`](../../deploy/backup/README.md).
- [`scripts/dependency-audit-check.ts`](../../scripts/dependency-audit-check.ts), [`scripts/dependency-audit-exceptions.ts`](../../scripts/dependency-audit-exceptions.ts), [`.github/workflows/keamanan.yml`](../../.github/workflows/keamanan.yml).
- [`docs/awcms/data-lifecycle.md`](../awcms/data-lifecycle.md) (legal and tax retention warning).

## Amendment 2026-12-27 — the statutory numbers no longer wait for counsel (ADR-0201)

- **Decision maker:** the owner, in the choice dialogue of 2026-12-27 (ADR-0201).
- This is the project's own reading of the law, not legal advice: [`legal-basis-and-retention.md`](../awcms/legal-basis-and-retention.md).

- **Breach of personal data:** the controller tells the people concerned and the authority within 3 x 24 hours (UU PDP Pasal 46(1)). The operator tells the tenant at once, at the latest 24 hours after T0, the first credible indication (payroll breach runbook, section 5). The post-mortem deadline of this ADR is a separate, internal number.
- **Retention:** tax, accounting and payroll records have a legal minimum of 10 years from the end of the financial year. The list is in ADR-0201 section 3.
- **The 24 months for gate and incident records** are allowed: no text that was read sets a period. The file of a personal-data breach is kept for 5 years (project advice).
- The label "needs legal counsel" in this ADR is replaced by these answers. The approved numbers do not change.
