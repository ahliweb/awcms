🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0199-varnish-moves-to-the-9-1-lts-series-because-7-5-no-longer-receives-security-fixes.id.md)

# ADR-0199 — Varnish moves to the 9.1 LTS series, because 7.5 no longer receives security fixes

- **Status:** Accepted
- **Date:** 2026-12-22
- **Decision maker:** ahliweb (owner), decided 2026-12-22 through the standard choice dialog (issue #2220).
- **Related:** [ADR-0042](0042-varnish-edge-cache-auto-activation.md) (the edge cache, unchanged by this ADR), [`docs/awcms/dependency-governance.md`](../awcms/dependency-governance.md) (a major version needs an ADR and a compatibility matrix), PR #2204 (the 8.0 bump this replaces)

## Context

`infra/varnish/docker-compose.varnish.yml` pinned `varnish:7.5`. The vendor's release page, read on 2026-12-22, lists three supported series:

| Series    | Supported until |
| --------- | --------------- |
| 9.1 (LTS) | 2028-04-30      |
| 9.0       | 2027-04-30      |
| 6.0       | 2027-04-30      |

7.5 is not one of them, and neither is the 8.0 that Dependabot offered in #2204. The Docker Official Image is built only for 9.1 and 9.0.

Since 9.0 the original project continues as Vinyl Cache, while Varnish Software keeps the name Varnish Cache. The `varnish` image on Docker Hub follows Varnish Software, so the image name does not change.

## Decision

1. The repository pins `varnish:9.1.1` by tag and index digest.
2. `infra/varnish/default.vcl` does not change. What may be cached, for how long, and who may purge stay exactly as ADR-0042 defines them.
3. Patch releases of 9.1 follow the normal rule for images: one pull request each, with a `docker run` check. A new major series needs its own ADR.
4. This ADR changes the repository only. Moving a running deployment is an operator step (below).

## Compatibility matrix

Measured on 2026-12-22 with the `default.vcl` from `main` and the same `varnishd` arguments as the compose file.

**The VCL in front of a stand-in backend, in a closed Docker network**

| Check                                                                                     | 7.5.0 | 8.0.2 | 9.1.1 |
| ----------------------------------------------------------------------------------------- | ----- | ----- | ----- |
| The VCL compiles and `varnishadm ping` answers                                            | yes   | yes   | yes   |
| A tagged page: `MISS`, then `HIT`                                                         | yes   | yes   | yes   |
| Never cached: untagged, `Set-Cookie`, `/admin`, `/api`, `Authorization`, a session cookie | yes   | yes   | yes   |
| Purge by `POST` and by `BAN`: the next request is a `MISS`                                | yes   | yes   | yes   |
| Purge refused: wrong token 403, invalid key 400, and the page stays a `HIT`               | yes   | yes   | yes   |
| Purging another key leaves the page in the cache                                          | yes   | yes   | yes   |
| `Surrogate-*` headers never reach the client                                              | yes   | yes   | yes   |
| `GET http://a` sent with `Host: b`: the host the application receives                     | `b`   | `a`   | `a`   |

Only the last row differs. Browsers do not send that form to an ordinary server, and 8.0 and later follow RFC 9112 §3.2.2.

**The real application behind the image**

Built from this repository, on PostgreSQL 18.7 with the least-privilege roles, `EDGE_CACHE_MODE=on`, and purges sent by `bun run edge-cache:purge`.

| Check                                                                                            | 7.5.0       | 9.1.1       |
| ------------------------------------------------------------------------------------------------ | ----------- | ----------- |
| A published post, the blog index and the feed: `MISS`, then `HIT`                                | yes         | yes         |
| Never a `HIT`: `/admin` signed in or not, the post read with a session cookie, `/api/v1/health`  | yes         | yes         |
| The post is edited: readers keep the old title until the purge job runs                          | yes         | yes         |
| The job reports `sent=2 failed=0`: the next request is a `MISS` with the new title, then a `HIT` | yes         | yes         |
| 5,000 requests for the cached post                                                               | 5,000 `HIT` | 5,000 `HIT` |
| Memory of the container after those requests                                                     | 56 MiB      | 61 MiB      |

Not measured: load on a real server, and a cache close to its 256 MB limit.

## Consequences

- The cache tier gets security fixes until 2028-04-30.
- Nothing in this repository warns when a pinned series reaches its end of support. 7.5 passed that date unnoticed; it was found while reviewing #2204. Until something checks this, the date above is the reminder.
- The Cloudflare tier in front of Varnish is not affected, and neither is its staleness bound (gap C14).

## Moving a running deployment

The cache lives in memory, so replacing the container empties it. The first request for each page goes to the application until the cache is warm again.

1. Pull the new image and recreate the Varnish container only.
2. Run the acceptance test in [`docs/awcms/environments.md`](../awcms/environments.md) §Acceptance test. A container that starts is not proof that purging works.
3. **To go back:** restore the previous image line and recreate the container. No data is involved.

## Alternatives considered

- **9.0.** Supported a year less than 9.1, with no advantage found.
- **8.0 (#2204).** No longer supported either.
- **Staying on 7.5.** No work now, and no more security fixes.
- **6.0.** Still supported, but older than what runs today, and the official image is no longer built for it.

## References

- Vendor release and support dates: <https://www.varnish.org/releases/>
- Upgrade notes for 8.0: <https://www.varnish.org/docs/whats-new/upgrading-8.0/>
- Series built for the official image: <https://github.com/docker-library/official-images/blob/master/library/varnish>
- Vinyl Cache and Varnish Cache: <https://vinyl-cache.org/organization/on_vinyl_cache_and_varnish_cache.html>
