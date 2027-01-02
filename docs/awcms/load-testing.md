🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](load-testing.id.md)

# Distributed load testing (Issue #1283, ADR-0161)

> A **procedure**, not a result. **No baseline on an approved, production-like
> environment is recorded.** The figures that exist are local or
> GitHub-hosted-runner figures, neither of them NFR evidence
> (§Measured baseline).

## What this is for

ADR-0161 makes capacity targets measured NFRs: an edge request rate with a hit
ratio of 99% or more, **p95 under 500 ms** at the origin, admin and API reads at
p95 500 ms and writes at 900 ms, and a **spike of 10x traffic within 60 seconds
with 5xx at or below 1%**. The only earlier HTTP test (July 2026) was capped at
roughly 800 rps by the test client, so it said nothing about the application.
This harness exists so that a result can be trusted: it drives load from several
generators and rejects a run whose limit came from the generators.

## Where the load may run

Only against an **ephemeral per-run environment** (owner decision on #1281,
option A): a separate app plus a throw-away PostgreSQL with synthetic data,
created for one run and destroyed after it. No permanent load-test environment
exists, and load is never sent to the live deployment (ADR-0083,
[`environments.md`](environments.md)).

```mermaid
flowchart LR
    Up[loadtest:env:up] --> DB[(throw-away PostgreSQL\ntmpfs, marked, random secrets)]
    Up --> App[app container\nDockerfile.production]
    Up --> Seed[synthetic tenant, owner, posts]
    Run[loadtest:run\nN k6 generators] --> App
    Run --> Sat[CPU / network / dropped-iteration\nsampling per generator]
    Run --> Files[summary + saturation files per generator]
    Files --> Merge[loadtest:merge]
    Merge --> Verdict{limit came from the\nsystem under test?}
    Verdict -->|yes| Accept[record the numbers]
    Verdict -->|no| Reject[do not record; add generators]
    Accept --> Down[loadtest:env:down]
    Reject --> Down
```

## Safety interlocks

- The database is created by the same compose project that starts the app. The
  tooling **never reads `DATABASE_URL`** or any credential from the caller; the
  migration child process gets an environment built from scratch.
- Before any write, the tooling checks that the database is named
  `awcms_lt_<run id>` and carries the comment `awcms-loadtest-ephemeral:<run
id>`, which it wrote itself. Anything else aborts.
- The seed talks only HTTP and refuses a non-loopback target. Both published
  ports bind to `127.0.0.1`.
- Every credential is random per run. The credentials file is mode `0600` in a
  `0700` directory under `$XDG_RUNTIME_DIR` (or `~/.cache` when it is unset,
  never the shared OS temp directory) and is deleted by `down`. The env file is
  built only from generated values and this run's own database, never from an
  HTTP response. Nothing secret is printed, logged or committed.
- `loadtest:run` refuses to start unless `LOADTEST_TARGET_APPROVED` equals the
  run id, and the k6 `setup()` aborts unless the tenant seeded **for this run**
  answers on the target. A mistyped URL fails there, before any load.
- `loadtest:run` refuses any `--base-url` whose host is not loopback or a
  private address (RFC 1918, `localhost`, `*.localhost`, `::1`) unless the host
  is repeated with `--confirm-remote-target <host>`. The tool cannot know which
  host is production, so anything routable needs that second, explicit step.
  Never aim it at production.
- The app runs as `APP_ENV=production` with the least-privilege `awcms_app` and
  `awcms_setup` roles activated, so RLS is exercised as in production rather
  than bypassed by a superuser.

## Procedure

Prerequisites: Docker with the compose plugin, Bun, and [k6](https://k6.io) on
every generator machine (or `--k6-docker`, which runs `grafana/k6` on the host
network). Run from the repository root.

```bash
# 1. Create the environment (prints the target URL; writes a 0600 env file).
bun run loadtest:env:up -- --run-id lt-baseline1 --posts 50

# 2. Load the credentials into the shell (the file is not printed).
set -a; . "$XDG_RUNTIME_DIR/awcms-loadtest-lt-baseline1/loadtest.env"; set +a

# 3. Three generators on this machine, public pages, ramp then hold.
bun run loadtest:run -- --run-id lt-baseline1 --base-url "$LOADTEST_BASE_URL" \
  --tenant-code "$LOADTEST_TENANT_CODE" --scenario public-page \
  --profile baseline --target-rps 1500 --generators 3

# 4. Merge, read the verdict.
bun run loadtest:merge -- --run-id lt-baseline1 --generators 3

# 5. Destroy everything (containers, database, image, env file).
bun run loadtest:env:down -- --run-id lt-baseline1
```

**Scenarios** (`--scenario`): `public-page` (blog index and posts, cacheable,
no login), `admin-read` (`GET /api/v1/offices`, authenticated, tenant-scoped,
uncacheable), `api-write` (`POST /api/v1/blog/posts`, creates synthetic drafts).
**Profiles** (`--profile`): `smoke` (15 s, to check wiring; never accepted as a baseline), `baseline` (60 s
ramp, hold, default 5 min, `--hold` to change), `spike` (normal rate for 2 min,
10x within 60 s, hold, return). `--target-rps` is the **aggregate** rate; each
generator drives its share.

**More than one machine.** Generators on separate machines run the same command
with the same `--run-id`, `--total-generators` and `--start-at <epoch ms>`, each
with its own `--generator-id` (`g1`, `g2`, ...) and credentials in its own
environment, aimed at a target that machine can reach. Then copy every
`<gen>.summary.json` and `<gen>.saturation.json`, plus `resources.json` from the
machine that hosts the environment, into one `loadtest/results/<run id>/`
directory and run `loadtest:merge` with `--generators N`. The ephemeral
environment binds to loopback, so a multi-machine run needs the operator to
expose it deliberately (for example an SSH tunnel per generator); that exposure
is the operator's decision, not the tool's.

The four scenarios in the issue map as: (1) public page through the CDN and (2)
the same page at the origin are one scenario, `public-page`, with `--base-url`
pointing at the CDN hostname or at the origin; the CDN hit ratio comes from the
CDN's analytics, not from k6; (3) `admin-read`; (4) `api-write`. A run through a
CDN additionally needs a CDN hostname in front of an environment the owner has
approved for that; the loopback-only ephemeral environment cannot provide it.

## Reading a result

`loadtest:merge` prints one report and exits `0` only when the result is
**accepted**.

| Field                   | Meaning                                                                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| mean rps                | Requests over run duration, summed across generators. k6 summaries carry no instantaneous peak.                                                 |
| latency p50/p90/p95/p99 | Shown as a request-weighted mean of the generators and as the **worst generator**. Percentiles cannot be merged exactly; the worst one decides. |
| 5xx rate                | Aggregated across generators. HTTP 429 is counted separately and makes the run not accepted: a rate limiter, not capacity, shaped it.           |
| k6 thresholds           | p95 under 500 ms (writes 900 ms) and 5xx at or below 1%: the ADR-0161 shapes.                                                                   |
| client saturation       | Per generator: CPU peak, network peak against the NIC speed, and dropped iterations (k6 could not keep the arrival rate).                       |

**Acceptance.** A result is accepted only if every expected generator reported,
no generator exceeded its limits (defaults: CPU 70%, network 70% of the NIC
speed, dropped iterations 1%; `--max-cpu`, `--max-net` on `loadtest:merge`), and
there was no HTTP 429. An unknown NIC speed counts as not accepted (pass
`--link-mbps` to `loadtest:run` when the kernel cannot report it, for example in
a VM). **A run that is not accepted is not a baseline**: add generators or lower
the target until the limit visibly sits on the application side.

**Shared development host.** The CPU check reads whole-host CPU, so on a
machine with neighbours it rejects every run for reasons unrelated to the
generators. `loadtest:merge --cpu-basis process` judges instead the CPU of the
k6 processes of the run (matched by the binary name `k6` and the run id, read
from `/proc`; a percentage of the whole host's capacity) and prints the host
CPU peak and load average beside it. It is strictly opt-in, an unattributable
figure counts as not accepted, and the report is then labelled "Local, not an
NFR measurement": neighbours may still have starved the app. Use the default
`host` basis for any run that is meant to count. The report also shows
iterations next to requests: a locale redirect makes one public page view two
requests.

When the environment runs on the same machine as `loadtest:run` (the local and
the workflow case), the run also samples the application and database containers
(`docker stats`) and the connections to the run database (`pg_stat_activity`)
from the start of the load, writes `resources.json`, and `loadtest:merge` prints
average and peak CPU (100% is one core) and the peak connection count. The
sampling interval is 5 seconds plus the time one collection takes. The sampling
itself costs a little CPU on that host and in the database container. It never
changes the acceptance verdict. A generator machine that does not host the
environment reports "not collected"; read the figures on the application host
then. The HTTP latency metric inside the app is not wired yet (ADR-0161, issue
#1287), so latency comes from k6 only.

### Comparing with ADR-0161

| ADR-0161 initial value                                       | How to compare                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Origin dynamic 2,000 rps per 2-vCPU node at p95 under 500 ms | Highest `public-page` rate at the origin that is accepted and passes the thresholds, divided by the node's vCPUs |
| Admin read p95 at most 500 ms, write at most 900 ms          | `admin-read` and `api-write` p95 at a stated concurrency                                                         |
| Spike 10x in 60 s, 5xx at most 1%                            | `spike` profile: thresholds pass and the 5xx rate stays within bound                                             |
| Hit ratio 99% or more                                        | CDN analytics during a CDN run; not measurable in the ephemeral setup                                            |

Per the ADR-0161 amendment of 2026-12-01 (Issue #1509), the first row is proven as origin rps per 2-vCPU node with the edge cache engaged at a stated hit ratio (99% or more for public pages). An uncached run is recorded as the worst-case ceiling, not as a pass or fail of that row.

Record, for each value, whether it holds or needs revising, with the date, the
hardware of the app host and the generators, and the run id.

### Comparing two runs

`loadtest:merge` writes `merged.json` (the structured result: mean rps, p50/p90/p95/p99
worst-generator latency, 5xx rate, dropped ratio, accepted flag). To compare two
runs, for example before and after a change:

```bash
bun run loadtest:compare -- --before lt-before1 --after lt-after1
```

It prints the delta of each metric with a verdict (`better`, `worse`, or `same`
within a 5% noise band). The runs are reported **not directly comparable**
(exit code 1, table still printed) when the scenario, profile, target rate or
generator count differ, or when either run was not accepted: a rejected run is
not a baseline. Percentiles compare the worst generator, the conservative bound.
Compare only runs from the same environment and hardware.

## Running it on GitHub (manual, indicative)

Owner decision of 9 December 2026 (#1283, #1508, #1632): the harness can be
run without a workstation through the **Load test (manual, indicative)**
workflow (`.github/workflows/loadtest.yml`). It is `workflow_dispatch` only (Actions tab, "Run
workflow"; never on push, pull request or schedule), uses the same ephemeral
environment and the same four commands (`loadtest:env:up`, `loadtest:run`,
`loadtest:merge`, `loadtest:compare`), reads no repository secret, and destroys
the environment at the end. Only one load run executes at a time.

**Every number it produces is indicative.** App, PostgreSQL (tmpfs,
`fsync=off`) and the k6 generators share one small GitHub-hosted VM with
neighbours, and there is no CDN. It shows relative movement between two runs of
the same runner type (before and after a change, N=1 versus N=2 processes). It
is **not** an ADR-0161 baseline, it is not production-equivalent, and the
"held / revise" verdict per ADR-0161 value still waits for the environment of
#1281. The job summary says so on every run.

| Input           | Meaning                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `scenario`      | `public-page`, `admin-read` or `api-write`                                                                                        |
| `profile`       | `smoke` (wiring only), `baseline` or `spike`                                                                                      |
| `target_rps`    | Aggregate rate, 1 to 5000                                                                                                         |
| `hold`          | Hold time of the `baseline` profile, such as `2m`                                                                                 |
| `generators`    | k6 generators on the runner, 1 to 4                                                                                               |
| `posts`         | Synthetic published posts, 1 to 500                                                                                               |
| `edge_cache`    | `off` (uncached origin, the worst case), `auto` or `on`                                                                           |
| `process_count` | `APP_PROCESS_COUNT` of the app container, 1 to 4 (#1508, ADR-0172)                                                                |
| `app_cpus`      | CPU pin of the app container, `0` for none (use `2` to compare N=1 with N=2)                                                      |
| `cpu_basis`     | `process` (default here: the CPU of the k6 processes) or `host`; see §Reading a result                                            |
| `baseline_ref`  | Optional git ref measured first as "before", then compared with the dispatched ref by `loadtest:compare` (#1632); empty = one run |

Inputs are validated and reach the shell only through the environment. Each
run uploads `loadtest-results/` as an artifact (per-generator summary and
saturation files, `merged.json`, the text reports and `compare.report.txt`,
kept 30 days) and prints the reports in the job summary.

- **#1632 (locale 307 hop and two transactions per public view):** dispatch with
  `scenario=public-page`, `edge_cache=off`, a fixed `target_rps` and
  `baseline_ref` set to the commit before PR #1706. The comparison is only
  meaningful when both runs are accepted; `loadtest:compare` says so and exits
  1 otherwise.
- **#1508 (scaling of `APP_PROCESS_COUNT`):** dispatch twice on the same ref with
  the same `app_cpus` (for example `2`) and `process_count` 1 then 2, and compare
  the two merged reports by hand: the workflow compares a ref against a ref, not
  two settings. The coherence tests across two real processes of #1508 are
  integration tests and are not run by this workflow.
- A `baseline_ref` checkout builds its own app image with its own copy of the
  harness; a ref older than the `--process-count` / `--app-cpus` flags ignores
  them (the "before" app then runs one unpinned process).

## Limits of the ephemeral environment

It is one host, one PostgreSQL on tmpfs with `fsync=off`, no CDN, no Varnish and
no Redis (`EDGE_CACHE_MODE=off` unless `--edge-cache` is given). Disk-bound
database behaviour and CDN hit ratio are therefore **not** represented, and
the synthetic data is one tenant with `--posts` published posts. Say so in any
report. If the owner approves a second environment for a CDN run, that is a
separate decision under ADR-0083.

## Measured baseline

**No approved-environment baseline** (issue #1283 steps 3 and 4). Two sets of
figures exist, both labelled and neither of them NFR evidence:

- [`capacity-baseline-2026-11-22.md`](capacity-baseline-2026-11-22.md): local
  workstation, found the first limit of an uncached origin (the interactive
  database pool).
- [`capacity-indicative-2027-01-02.md`](capacity-indicative-2027-01-02.md):
  GitHub-hosted runner, `public-page`, `admin-read` and `api-write`, with the
  state of each ADR-0161 value.

### Local dry run, 15 November 2026 (NOT an NFR measurement)

Recorded only to show the harness works end to end and what it rejects. The
environment was the ephemeral one above, on a developer workstation (20 logical
CPUs) that was **shared with unrelated builds and tests**: the load average was
between 22 and 143 during the runs. Three k6 generators (`--k6-docker`) ran on
the same host as the app and the database, so generator and system under test
competed for the same CPUs. Synthetic tenant with 50 posts, no CDN, no edge
cache, PostgreSQL on tmpfs. Profile `baseline` with `--hold 60s`.

| Scenario                     | Target rps | Mean rps | p95 ms | p99 ms | 5xx   | Dropped | Accepted |
| ---------------------------- | ---------- | -------- | ------ | ------ | ----- | ------- | -------- |
| `public-page` (smoke)        | 150        | 243      | 429    | 699    | 12.9% | 5.6%    | no       |
| `public-page`                | 40         | 33       | 13     | 41,735 | 2.4%  | 39.3%   | no       |
| `admin-read`                 | 40         | 27       | 10     | 23     | 0%    | 0%      | no       |
| `api-write` (synthetic post) | 20         | 14       | 25     | 36     | 0%    | 0%      | no       |

**None of these is accepted**: the saturation check reported a generator CPU
peak of 78% to 93% (limit 70%). That sampler reads whole-host CPU, so on this
shared workstation it cannot tell the generators from the neighbours; the check
did what it is for and refused the numbers. Treat every figure above as
indicative of nothing but the harness. Do not compare it with ADR-0161.

One observation is worth following up, without drawing a capacity conclusion:
at 150 rps on public blog pages the app logged
`database.pool.rejected` for the `interactive` work-class (8 active, queue of
32 full) and answered 5xx. Uncached public rendering takes a pooled connection
per request, so with `EDGE_CACHE_MODE=off` the origin's ceiling is set by that
pool and its queue. Whether that holds on the approved environment, and whether
the work-class limits need revisiting, is for the approved-environment run.
The long p99 in the second row coincided with the heaviest host load and is
not reproduced on the other scenarios.

When the approved-environment run is done, add its table here (date,
environment, method, run id, accepted yes/no, per-scenario numbers, and the
held/revise verdict per ADR-0161 value) in the same pull request, in both
languages.

## Related

- ADR-0161 (capacity targets are measured NFRs; accepted 2026-11-12, its document lands with its own pull request), [ADR-0083](../adr/0083-this-template-deploys-to-one-environment.md)
- [`environments.md`](environments.md), [`edge-cache-architecture.md`](edge-cache-architecture.md), [`database-capacity-runbook.md`](database-capacity-runbook.md)
- Code: `loadtest/` (`k6/awcms.js`, `run.ts`, `merge-results.ts`, `lib/`, `ephemeral/`)
