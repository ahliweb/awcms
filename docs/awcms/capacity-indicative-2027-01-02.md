🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](capacity-indicative-2027-01-02.id.md)

# Capacity results on GitHub-hosted runners, to 2 January 2027 (INDICATIVE; not NFR evidence)

> **These figures are indicative, not a baseline for any ADR-0161 NFR.** App,
> PostgreSQL (tmpfs, `fsync=off`) and the three k6 generators shared one
> GitHub-hosted VM, with no CDN (owner decision of 9 December 2026, issue
> #1283). Every rate below is a rate the system carried, not its limit.

Method and tooling: [`load-testing.md`](load-testing.md). Targets:
[ADR-0161](../adr/0161-capacity-targets-are-measured-nfrs-and-the-scale-path-is-staged.md).
The earlier workstation figures, which did reach a limit, are in
[`capacity-baseline-2026-11-22.md`](capacity-baseline-2026-11-22.md).

## Method and environment

Workflow **Load test (manual, indicative)** on `main`, runner `ubuntu-latest`
with 4 logical CPUs, ephemeral environment (`Dockerfile.production`,
`APP_ENV=production`, RLS roles `awcms_app` and `awcms_setup`), one synthetic
tenant with 50 posts. Profile `baseline` (60 s ramp, 2 min hold, 15 s ramp
down), 3 generators on the same VM, `edge_cache=off`, one app process, no CPU
pin, saturation CPU basis `process`.

| Scenario      | Run                                                                      | Date (UTC)  | Commit      |
| ------------- | ------------------------------------------------------------------------ | ----------- | ----------- |
| `public-page` | [48462934930](https://github.com/ahliweb/awcms/actions/runs/48462934930) | 10 Dec 2026 | `92d669ac`  |
| `admin-read`  | [53274984188](https://github.com/ahliweb/awcms/actions/runs/53274984188) | 2 Jan 2027  | `64007f653` |
| `api-write`   | [53275000609](https://github.com/ahliweb/awcms/actions/runs/53275000609) | 2 Jan 2027  | `64007f653` |

The `public-page` run is older than the other two and measured an older commit,
on which one page view was two HTTP requests (a locale redirect).

## Results

Latency is the worst generator's value. Mean requests/s is over the whole run,
including the wait before the start and both ramps, so it is lower than the
target while the target was held.

| Scenario                          | Target per second | Requests | Mean requests/s | p50 ms | p95 ms | p99 ms | 5xx | Dropped | k6 own CPU peak | Host CPU peak | Accepted |
| --------------------------------- | ----------------- | -------- | --------------- | ------ | ------ | ------ | --- | ------- | --------------- | ------------- | -------- |
| `public-page` (2 requests a view) | 300 views         | 99,004   | 475.9           | 1.8    | 2.9    | 4.5    | 0%  | 0       | 5.2%            | 36%           | yes      |
| `admin-read`                      | 300 calls         | 49,508   | 238.7           | 5.3    | 6.6    | 8.4    | 0%  | 0       | 4.5%            | 48%           | yes      |
| `api-write`                       | 150 calls         | 24,714   | 119.0           | 9.0    | 11.5   | 14.0   | 0%  | 0       | 3.5%            | 72%           | yes      |

The `api-write` run is accepted only with `--cpu-basis process`: its peak host
CPU of 72% is above the 70% limit of the default basis.

No run saw HTTP 429. "Accepted" means the generators were not the limit. It does
not mean a limit of the application was found: these runs passed their
thresholds at the rate asked for.

**Scenario 1, the public page through a CDN, was not run.** No environment with
a CDN exists and none is approved for load, so there is no CDN figure and no hit
ratio.

**Not recorded for these three runs:** application CPU, database CPU and
database connections. The harness did not collect them when they ran. It does
since issue #1283 added the sampler (see [`load-testing.md`](load-testing.md)
§Reading a result), so a later run reports them.

## Against the ADR-0161 initial values

| ADR-0161 initial value                                                          | Evidence                                                                                                                                       | Verdict                                                                                                              |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Origin 2,000 rps per 2-vCPU node, p95 < 500 ms, edge cache engaged at >= 99%    | Uncached only: 300 views/s at p95 2.9 ms on a 4-CPU VM, no ceiling reached. The workstation run found the uncached limit at 300 to 400 views/s | **Open.** Neither held nor in need of revision: the row is proven with the edge cache engaged (amendment 2026-12-01) |
| Admin read p95 <= 500 ms, write <= 900 ms, at a stated number of users a tenant | p95 6.6 ms at 300 reads/s, 11.5 ms at 150 writes/s                                                                                             | **Within bound here, not settled:** tmpfs with `fsync=off`, and no number of concurrent users was stated             |
| Spike 10x in 60 s, 5xx <= 1%                                                    | Not run on a runner. Workstation run: 30 to 300 iterations/s with 0% 5xx                                                                       | **Open.** No spike above the sustained limit has been run                                                            |
| Hit ratio >= 99%                                                                | None                                                                                                                                           | **Open:** needs a CDN                                                                                                |

On the workstation, with the app limited to 2 CPUs, the admin read failed at 600
reads/s.

**No ADR-0161 value is revised on this evidence**, and none is proven. The
availability row of the ADR is proven by uptime monitoring, not by a load test.

## What is still needed

- An environment with a CDN, approved for load (#1281 chose ephemeral per-run
  environments, which have none), for scenario 1 and the hit ratio.
- A production-like app host and database disk for the per-node origin figure,
  with the edge cache engaged.
- A stated number of concurrent users per tenant for the admin row.
