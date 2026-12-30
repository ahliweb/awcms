🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](ci-cd-hybrid-roadmap.id.md)

# Portable CI and supply-chain security for AWCMS

## Metadata

- Version: `v1.5.0`
- Last updated: `2026-12-31`
- Changeset: `Describes the command that fetches the per-SHA evidence and judges it.`
- Type: `reference`

Status: implementation proposal; nothing in this document changes a workflow, host or secret. Tracking issue: https://github.com/ahliweb/awcms/issues/2056.

## Scope (P1)

- Audit the CI scripts that already exist, then keep one canonical entrypoint per concern: `bun run check` (the `quality` job), `bun run ci:local` (every pull-request job, held to the workflows by `tests/ci-local-parity.test.ts`) and the workflows under `.github/workflows/`.
- Coverage to confirm, not to rebuild: lint, typecheck and unit tests; RLS, ABAC and tenant-isolation integration suites; dependency, secret and SAST checks (ADR-0173, ADR-0176); build. Test data stays synthetic.
- Runners: pull requests from untrusted code stay on GitHub-hosted runners (every `runs-on` in the current workflows is `ubuntu-latest` or `ubuntu-24.04`). Local verification before a push goes through the canonical entrypoint above, not a parallel script.
- This repo deploys to ONE environment (ADR-0083). Do not invent a staging or UAT stage for the upstream template; downstream deployments own theirs.
- Release evidence follows the artifact type: release manifest, pinned tool versions, SBOM and provenance for the published image (`release.yml` already builds the SBOM and attests provenance), downstream consumer validation, and a template version rollback path.
- Failure tests: a failing required check must block, and evidence recorded for one commit must be treated as stale when the commit SHA changes.

## Contract and acceptance

- Review `AGENTS.md`, the ADRs, the tracking issue and the existing pipelines before changing anything; the same canonical entrypoints run in local CI and hosted CI.
- Record, per run: pinned dependencies and tools, exit status, resource profile, exact commit SHA, pipeline digest, test report, and artifact digest where an artifact exists. `NOT_RUN` is never `verified`.
- Required checks must be `SUCCESS`; human approval follows the repository ruleset; a release lock and a rollback step exist before a release.
- This documentation change does not modify workflows, hosts or secrets. The index and changelog are updated with it.

## Failure and stale-evidence tests (status 2026-12-12)

- Implemented in `scripts/ci-local.ts`, tested in `tests/ci-local.test.ts`: a failing job makes the whole run fail (exit 1) whatever else passed, `--allow-skip` never hides it, and a run whose `HEAD` SHA changed between start and end (or could not be read at either end) is `STALE` (exit 3) and never `PASS`. The check fails closed.
- `ci:local` prints its summary but persists nothing; the persisted record is the hosted one below.

## Per-SHA evidence artifact (owner decision 2026-12-16)

Evidence per commit SHA is a JSON artifact uploaded by the GitHub-hosted run. No manifest is committed to the repository.

- The `evidence` job in `.github/workflows/ci.yml` runs after every other job (`if: always()`, `contents: read`), executes `bun scripts/ci-evidence.ts`, and uploads `ci-evidence.json` as the artifact `ci-evidence-<run id>-<run attempt>` with an explicit 90-day retention. It is not a required check and changes no required check name.
- The document (schema checked by `ajv` inside the script, tested in `tests/ci-evidence.test.ts`) records: the exact commit SHA (the pull request head, not the merge commit), ref and event; repository, workflow, run id and attempt; runner OS and architecture; the Bun version; SHA-256 of `bun.lock` and `package.json`; SHA-256 of every workflow file and one pipeline digest over them; and per job its result and verdict.
- Verdicts: only a job result of `success` is `verified`; `failure` is `failed`; `skipped`, `cancelled` or anything unknown is `not_run`, never `verified`. The run is `failed` if any job failed, `incomplete` if any job did not run, `verified` otherwise.
- The output is deterministic (no wall-clock time) and the script makes no network call and reads no secret.
- Stale detection: `verifyEvidenceForSha` returns `STALE` when the document names a different commit than the one being judged, and `INVALID` when it does not match the schema.
- Reading it back: `bun run ci:evidence:verify [--sha <full sha>]` finds the newest CI run of that commit, downloads its artifact and judges it. The document must name that run, its verdicts must follow from its job results, and GitHub must report the run as successful. Exit codes: 0 `verified`, 1 `failed` or `INVALID`, 2 `incomplete`, `NOT_RUN` or unreadable (an artifact expires after 90 days), 3 `STALE`, 64 a usage error. With `--file` it judges a file that is already here and asks for no run, so a file written by hand passes. It needs the `gh` CLI, signed in, and only reads.
- The run of a pull request tests the merge of the commit with `main` as it was then. A later change of `main` does not make the evidence `STALE`. Only the CI run with the highest id counts, not an older one that ran again.
- It is no merge gate. The document is written by the code of the commit it describes, so a pull request that changes the evidence script can write anything. The required checks and the ruleset decide.
- Remaining, not covered here: an SBOM or artifact digest in this record (the published image's SBOM and provenance stay in `release.yml`).

## References

- [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- [NIST SSDF](https://csrc.nist.gov/pubs/sp/800/218/final)
- [SLSA](https://slsa.dev/)

## Ansible and DevSecOps (validated 2026-12-12)

No Ansible content exists in this repository today (searched 2026-12-12). Ansible is for operators who provision or roll out a downstream that owns a deployment; core template does not gain infrastructure playbooks.

DevSecOps coverage is verified against the code that exists, not assumed:

- Cross-tenant RLS and ABAC tests, auth and session tests, upload tests and dependency checks run in the existing integration and security jobs.
- Threat model and data classification, code review, secret, SAST and SCA scanning, and IaC lint where the ecosystem applies; no redundant scanner is added over the existing leg.
- Pinned dependencies and toolchain; SBOM, provenance and signing by artifact type; negative, integration and security tests; a release gate and least-privilege deployment; monitoring, drift, CVE, incident and rollback handling.

If a downstream uses Ansible, the operator uses a reviewed role and inventory and a pinned, isolated execution environment. Check mode is not a sandbox. Preview credentials are read-only. Approval is bound to the plan, the target and the digest. No free-form shell, no free-form extra variables, and no secrets sourced from a pull request. Tests: syntax and lint, idempotence over two runs, and postconditions. Evidence names the exact SHA, toolchain, policy and artifact digest; `NOT_RUN` is not `verified`. Nothing in this document runs or deploys anything.

References: [Ansible check mode](https://docs.ansible.com/projects/ansible/latest/playbook_guide/playbooks_checkmode.html), [SSDF](https://csrc.nist.gov/pubs/sp/800/218/final), [SLSA](https://slsa.dev/).

## Changelog

### 2026-12-31 - v1.5.0

- `bun run ci:evidence:verify` added: it fetches the evidence of a commit and judges it.

### 2026-12-16 - v1.4.0

- Owner decision recorded: per-SHA evidence is a JSON artifact of the hosted run; the `evidence` job, `scripts/ci-evidence.ts` and the stale-evidence check are described.

### 2026-12-12 - v1.3.0

- Failure and stale-evidence tests of `ci:local` recorded (exit code 3, `STALE`), with the remaining gap named.

### 2026-12-12 - v1.2.0

- Rewritten in English (ADR-0097) with an Indonesian mirror; claims reconciled against ADR-0083, ADR-0173, ADR-0176 and the workflows; Ansible absence recorded.

### 2026-12-12 - v1.1.0

- DevSecOps and Ansible plan and acceptance criteria.

### 2026-12-12 - v1.0.0

- Baseline roadmap; no runtime change.
