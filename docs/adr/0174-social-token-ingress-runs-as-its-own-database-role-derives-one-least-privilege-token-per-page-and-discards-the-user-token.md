🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0174-social-token-ingress-runs-as-its-own-database-role-derives-one-least-privilege-token-per-page-and-discards-the-user-token.id.md)

# ADR-0174 — Social token ingress runs as its own database role, derives one least-privilege token per Page, and discards the user token

- **Status:** Accepted (2026-12-01). Docs only: the owner's decisions are recorded in the "Owner decisions" section below. Connector flags stay OFF until the implementing slices have passed the independent security review `AGENTS.md` requires for secret-handling code.
- **Date:** 2026-12-01
- **Decision maker:** ahliweb (owner). Decided 2026-12-01.
- **Resolves:** Issue [#1473](https://github.com/ahliweb/awcms/issues/1473) (finding M3 of the #1145 credential-path review, 23 November 2026). The issue names four things to decide; sections 1 to 4 below answer them in that order.
- **Blocks:** connectors leaving the flag: #1146, #1147, #1157, #1151, #1149, #1148.
- **Extends:** [ADR-0157](0157-social-publishing-is-an-account-scoped-publication-intent-and-per-account-job-module.md) section 6 (the dispatcher's credential path and the separate `awcms_social_dispatch` role), [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) I10 and section 5 (provider I/O outside transactions; secrets by reference).
- **Related:** [ADR-0162](0162-email-senders-verify-is-scheduled-hourly-as-a-named-app-role-exception.md) (the named `awcms_app` job exception, which this ADR declines to reuse), [ADR-0170](0170-an-external-account-id-is-claimed-by-verification-where-a-connector-can-prove-it-with-a-platform-release-action-for-disputes.md) (account-id claim by verification), [`provider-outcome-contract.md`](../awcms/provider-outcome-contract.md) (outcome classes, Issue #1410), [`provider-outage-runbook.md`](../awcms/provider-outage-runbook.md), [`src/modules/channel-accounts/README.md`](../../src/modules/channel-accounts/README.md), `sql/358`, `sql/373`, `sql/427`.

**Docs only.** No code, migration, OpenAPI, AsyncAPI or dependency is written here. Statements about a provider's token behaviour come from general knowledge of those APIs and are marked **needs verification**; they are not confirmed against current provider documentation and must be before any slice relies on them.

## Context

The credential **consumer** side exists and is hardened. The credential **producer** side does not.

1. **Nothing puts a provider token into the vault.** `ChannelOAuthAdapter` (`channel-accounts/application/oauth-adapter-registry.ts`) is a registry with no registered adapter, so `POST connections/oauth/start` answers `422 PROVIDER_ADAPTER_UNAVAILABLE`. The callback already leaves a durable hand-off (a `pending` connection holding the authorisation code and the PKCE verifier as ciphertext), and `activateConnectionGrant`, `acquireRefreshLease`, `completeRefresh` and `failRefresh` (`connection-directory.ts`) are written and tested, but have no production caller. `omnichannel-foundation.md` hands them to "the first connector job".
2. **The dispatcher cannot be that caller, by design.** `awcms_social_dispatch` (`sql/358`) reads one thing: the `provider_access_token` of a live, publish-granted social account, through a RESTRICTIVE row policy. It has no INSERT, no UPDATE and no read of codes, verifiers or refresh tokens. That is the property the H1 audit finding paid for. `awcms_worker` is also unsuitable: `whatsapp:dispatch` shares it and shares the key ring.
3. **The vault holds one `access_secret_id` per connection**, and `referenceFor` (`channel-sender-credential-adapter.ts`) resolves an oauth2 account only through `account.connection_id` to `connection.access_secret_id`; `account.secret_id` is ignored. The `sql/358` row policy is keyed on the account's own `connection_id` and refuses a borrowed parent credential (L10).
4. **A Facebook Page needs a Page token.** An OAuth grant by a person yields a **user** token. If the exchange job stored it, the dispatcher would hold a credential wider than a publish needs: every Page the person administers, plus the user-scoped permissions. Instagram, Threads, TikTok, YouTube and LinkedIn grant to one profile or channel, so the user-versus-Page distinction is Facebook's alone, but the principal and refresh questions apply to all six.
5. **Token lifetimes differ and the dispatcher refuses an expired token** (`CONNECTION_EXPIRED`, "wait for the connector's refresh"). Without a refresh job every connection stops publishing when its token expires.

The consequence of leaving this open is not only a missing feature. Whoever writes the first exchange job will pick a role, and the path of least resistance is `awcms_app` (the ADR-0162 exception) or a widened `awcms_social_dispatch`. Both put minting authority and decrypt authority in one principal, which is the shape the audit rejected.

## Decision

Recommendations. See "Open questions" for the owner's choices and the alternatives.

### 1. Principal: a third, dedicated role and its own jobs

Create a **new NOLOGIN role `awcms_social_token`** (name provisional) with its own login URL (`SOCIAL_TOKEN_DATABASE_URL`) and two scheduled jobs that run only as it:

- `social-publishing:token-exchange`: finishes a `pending` connection (exchange the code, derive the final token, activate).
- `social-publishing:token-refresh`: keeps live connections ahead of expiry.

The two are separate scripts so the exchange path can run at a cron cadence of one minute and the refresh path at a slower one, and so a fault in one does not stop the other. They share the role.

Normative properties, each with a required red test (a test that fails when the control is broken, lesson 11 of the audit list):

- **Separation of authority.** `awcms_social_dispatch` stays read-only and cannot read refresh tokens, codes or verifiers; `awcms_social_token` can never read an `access_secret` that is bound to a live account to publish with, beyond what refresh needs (below). The two roles are never granted each other's rights, and `security:readiness` pins both with the exact canonical policy expressions (`normalizePolicyExpression`) plus a behavioural probe inside a rolled-back transaction. Substring pins are refused.
- **Job class.** Both jobs are "dedicated-role jobs" in `scripts/jobs-env-allowlist.ts` (the `social-publishing:dispatch` and `telegram-engagement:dispatch` pattern): the runner withholds `DATABASE_URL`, `WORKER_DATABASE_URL` and `SETUP_DATABASE_URL`, the job checks `current_user` at start and refuses otherwise, and the key ring meets no login that can read a WhatsApp, Mailketing or Telegram secret.
- **Narrow grants, with value bounds, not only column bounds.** SELECT: only the columns the two jobs read, through a RESTRICTIVE policy that admits (a) `pending` connections of the six social providers with a hand-off, (b) the code and verifier secrets of exactly those connections, (c) the refresh secret and access secret of `active` or `expired` connections of the six providers. INSERT on `awcms_channel_secrets`: only purposes `provider_access_token` and `provider_refresh_token`, enforced by `WITH CHECK` (the role cannot write a webhook signing secret or an API token). UPDATE on `awcms_channel_provider_connections`: only the token-pointer and lifecycle columns, with a trigger that permits only the legal transitions (`pending` to `active` or `failed`; `active` to `expired`, `failed` or back to `active`) and refuses touching `tenant_id`, `provider`, `business_scope_*` or `connected_by`. DELETE on secrets: only rows it can already see and only of the two token purposes. The role may never widen its own view through UPDATE (lesson 2 and 5 of the audit list): `WITH CHECK` mirrors `USING`.
- **Tenant-scoped, one tenant at a time.** The jobs set the tenant GUC per claimed connection inside a short transaction, hold no transaction across provider I/O (ADR-0148 I10), and a failure for one connection or tenant never stops the others (lesson 7).
- **No ambient authority.** The role cannot run an operator action (no `accounts.*`), cannot read the account list beyond the columns it needs, and cannot publish.

**Reuse, not a second implementation.** The state-machine functions in `connection-directory.ts` keep their single implementation; the job passes its own `tx` and the grants, trigger and policy decide which statements are possible. A second hand-written UPDATE in the job is a review finding.

**Residual risk, stated, not removed.** A compromised `social-publishing:token-*` job that sets the tenant setting can read the **refresh** tokens (longer-lived than access tokens) of the six providers for every tenant, and can write a token of its choosing. Writing an attacker's token only lets that token publish to the attacker's own Page (the account binds an `external_id`, and the dispatcher posts to it), but it can degrade a tenant's connection. Mitigations: the job holds the key ring and the app secret and nothing else; nothing in the web application holds them; the Facebook Page flow (section 2) creates **no refresh token at all**, so for the largest provider the role holds nothing durable; and a provider allow-list per job run (`SOCIAL_TOKEN_PROVIDERS`) lets an operator run refresh for one provider family without the others.

### 2. Page tokens: derive one per Page, discard the user token, one connection per Page

For Facebook, the exchange job:

1. exchanges the code for a short-lived user token, then (needs verification) for a long-lived user token;
2. lists the Pages the person granted (`/me/accounts`; with granular consent the person chooses Pages in the provider's dialog, so the list is already the tenant's choice, needs verification);
3. for each Page, obtains the **Page token** (a Page token derived from a long-lived user token is documented as not expiring, needs verification) and stores it as that Page's `provider_access_token`;
4. **discards the user token in the same step**: it is held in memory only and never written. No user-token ciphertext is stored, not even transiently.

**One connection per Page**, not one connection with many Pages. This keeps the existing model intact (one `access_secret_id` per connection, the account's own `connection_id`, the `sql/358` policy unchanged) and gives least privilege per Page: revoking or losing one Page affects only its connection. The cost is that the single grant the person approved becomes N connection rows. The `pending` row the callback created is closed (its code and verifier are erased by `eraseHandoffSecrets` as today) once the Pages are derived, or marked `failed` with a coded reason.

Consequences that need a schema slice (S1, not designed here): a connection needs an external subject id (the Page id) so an operator can register the matching account, and a connection that no account claims within a bounded window (proposal: 24 hours) is revoked and its ciphertext hard-deleted by a bounded sweep, so unclaimed Page tokens do not accumulate. Registration verifies the Page id with the token it was issued ([ADR-0170](0170-an-external-account-id-is-claimed-by-verification-where-a-connector-can-prove-it-with-a-platform-release-action-for-disputes.md): a connector that can prove the id may claim it by verification), which also removes the need to trust the operator's typed id.

The other five providers keep one grant, one connection, one token pair; the exchange stores the access token and, where issued, the refresh token. Instagram and Threads (long-lived-token model) and TikTok, YouTube and LinkedIn (refresh-token model) are specified per provider in their own connector issues; this ADR fixes only the rules every one must follow.

**Failure of the exchange.** An authorisation code is single use and short lived (needs verification). A timeout after the request left is an **unknown** outcome (`provider-outcome-contract.md`): the code may be burned. The job never repeats the exchange with the same code; it marks the connection `failed` with a coded reason and the tenant re-authorises. The error text is scrubbed before it reaches any row (the provider response can carry a token).

### 3. The app secret: job-only, platform-owned by default, rotatable without a gap

- The OAuth **client secret** (`SOCIAL_META_APP_SECRET`, one per provider family, names provisional) is an environment value of the two token jobs **only**. The web application holds the public app id (it builds the authorisation URL) and never the secret. `awcms_social_dispatch`'s job holds the key ring and no app secret. `config:validate` refuses a deployment whose web process or dispatch job environment contains it (extending the existing ring-separation check).
- K11 S4 B: the publishing app is a **separate** Meta app from the WhatsApp Cloud app, so a leak of one cannot sign the other's calls.
- The default is a **platform-owned** app (one app, one secret, one app review). Tenant-owned ("bring your own app") apps are not admitted here; see Q4.
- **Rotation runbook** (to be a document in the connector slice): add `..._SECRET_NEXT`, deploy, switch the provider's app secret (needs verification whether the provider supports two active secrets; if not, rotation is a short maintenance window in which exchange attempts fail closed and users retry), remove the old value, run `social-publishing:token-refresh` once, confirm no connection is `failed` for a client-authentication reason. A rotation does not invalidate stored tokens (needs verification). The runbook also states what to do on suspected leak: reset at the provider first, then rotate, then force re-authorisation of every connection of that provider (revoke grant, hard-delete ciphertext).
- **`appsecret_proof` risk (Q6).** If the provider app is configured to require a proof signed with the app secret on every API call, the **dispatcher** would need the secret, which breaks the point above. The recommendation is to keep that setting off for the publishing app and not to ship a dispatcher that needs the secret; this needs verification and an owner answer before #1146.

### 4. Refresh: a leased, bounded, never-starving sweep with an atomic swap

- **Selection.** `token-refresh` selects connections whose token expires within the refresh window, ordered by `expires_at` ascending so the closest expiry is first and none starves above the batch limit (lesson 13), filtered in SQL to only rows it will process, with a `LIMIT` and a test above the limit. Windows are proposals needing a measured baseline: long-lived tokens (about 60 days, needs verification) refresh when 14 days remain, retrying hourly with the existing exponential back-off, with a visible warning at 7 days; short-lived tokens (about 1 hour for Google-family, about 24 hours for TikTok, needs verification) refresh when half the lifetime has elapsed, which needs a cadence of a few minutes. The cron cadence follows the shortest-lived provider that is enabled, so a deployment that enables only long-lived providers runs the sweep daily.
- **Lease.** `acquireRefreshLease` (compare-and-set, one winner of N racers) is taken before any provider call. A process crash leaves a lease that expires on its own (`REFRESH_LEASE_SECONDS`).
- **Provider call outside any transaction**, `ssrfSafeFetch` to a pinned host per provider, no redirects, bounded timeout, per-provider circuit breaker (`getProviderCircuitBreaker`, the metrics of Issue #1412).
- **Atomic swap.** In one short transaction: insert the new access (and, if the provider rotates it, refresh) secret, point the connection at them under the lease version (`completeRefresh` accepts only the holder's version), delete the old ciphertext. A refresh token rotated by the provider is written before the old one is deleted, so a crash never leaves a connection with no valid refresh token on our side.
- **Unknown outcome of a rotating refresh.** If the provider may have rotated the refresh token and the response was lost, the old token may already be dead. The job retries **once** with the same token (safe if the provider did not rotate) and otherwise degrades the connection to `needs_reauth` and its accounts to `degraded`; it never loops on a possibly-dead credential. `failRefresh` already expires the grant on a permanent failure.
- **Facebook Page tokens have no refresh.** They are re-derived only by re-authorisation. A `401` or "invalid token" answer from the dispatcher's publish call already maps to `needs_reauth`; nothing here retries it.
- **Observability.** Metrics follow the existing low-cardinality rules (provider family, outcome; never tenant or account id): connections by days-to-expiry bucket, refresh outcome, exchange outcome, lease contention. Audit rows at `info` for activation and `warning` for refresh failure and forced re-authorisation, with no secret, code or token in any field. A uniform answer for "no such connection", "not yours" and "not allowed" on any operator-visible status read (lesson 14).
- **Operator surface.** A read-only status on `/admin/channel-accounts` (days to expiry, last refresh outcome code, a Reconnect action that already exists as `oauth/start`). The screen is a slice of its own, with its `navigation` entry in the same change.

### 5. Out of scope

Provider-specific adapters and their per-provider token facts (the connector issues), the Meta app review and business verification (a prerequisite recorded in `omnichannel-foundation.md`, not a code task), WhatsApp Cloud system-user tokens (#1143, a different credential kind), any change to `sql/358`'s dispatch policy, and a KMS or vault adapter for the key ring.

## Slices (proposed, all behind the connector flags)

| Slice | Content                                                                                                                                                                                             | Gate to start                    |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| S1    | Migration: role `awcms_social_token`, column grants, RESTRICTIVE policies read and write, transition trigger, connection external subject id, unclaimed-connection sweep, `security:readiness` pins | ADR Accepted                     |
| S2    | `token-exchange` job (Facebook first), env allowlist class, `config:validate` secret-separation check, tests                                                                                        | S1 merged, security review of S1 |
| S3    | `token-refresh` job, lease, atomic swap, unknown-outcome handling, metrics                                                                                                                          | S2                               |
| S4    | Read-only status on the channel-accounts screen and the account registration verification of the Page id                                                                                            | S2; ADR-0170 mechanism           |
| S5+   | One connector issue per remaining provider (#1147, #1157, #1151, #1149, #1148), each stating its token model                                                                                        | S3                               |

Required red tests (each fails when its control is broken, proven by a temporary mutation): the role cannot INSERT a purpose outside the two token purposes; the role cannot UPDATE `tenant_id` or `provider`; the role cannot make an illegal grant transition; the role cannot widen its own view; `awcms_social_dispatch` still sees no refresh token, code or verifier after S1; the app secret is absent from the web and dispatch environments (`config:validate` red); a user token is never present in any row after the Facebook exchange (a probe over `awcms_channel_secrets` after a fake exchange); a refresh crash between provider response and swap leaves a usable old token or a clean `needs_reauth`; more connections than the batch limit are all eventually refreshed; one failing tenant does not stop the others; error text never carries a token.

## Consequences

- **Positive:** minting authority and publishing-decrypt authority stay in different principals; the largest provider's flow leaves no durable user token and no refresh token; the existing connection model, `referenceFor` and `sql/358` policy need no change; one connection per Page gives per-Page revocation; the consumer side's hardening is not undone.
- **Negative / trade-off:** a third social-credential role, two more dedicated-role jobs and their pins add operational and review surface; one grant becomes N connection rows; an unclaimed-connection sweep is new retention logic; the refresh sweep cadence must follow the shortest-lived enabled provider; the platform-owned app means one app review and one secret whose compromise affects every tenant's new grants.
- **Neutral:** the key ring and the existing rekey job are unchanged (the new role's rows are re-keyed by the same job as `awcms_app`); the OAuth start and callback remain as built.

## Alternatives considered

- **Run the exchange and refresh as `awcms_app` (the ADR-0162 exception).** Least new surface, and the job would reuse the existing functions as-is. Rejected as the recommendation: `awcms_app` can read and write every table, so the job would hold the key ring and a login that reaches far beyond channel secrets, and ADR-0162's own record calls its `awcms_app` choice provisional. Kept as the fallback if the owner prefers fewer roles (Q1).
- **Widen `awcms_social_dispatch` to write.** One role, one key ring. Rejected: it recreates the H1 finding in another form (a compromised dispatcher could mint and read tokens).
- **Store the long-lived user token and derive Page tokens on demand.** Allows re-deriving Page tokens without re-authorisation and detects user-level revocation. Rejected as the recommendation: the longest-lived and widest credential would sit at rest for every tenant, readable by the token role. Kept as Q2 option (b).
- **One connection holding many Pages.** Fewer rows. Rejected: breaks one `access_secret_id` per connection and the per-account policy, and loses per-Page revocation.
- **Tenant-owned provider apps.** Smallest blast radius per tenant and no platform app review. Rejected as the default: the tenant must own a verified app and a secret per tenant in the vault, which most tenants cannot do. Not excluded as an opt-in later (Q4).
- **Refresh on demand inside the dispatcher.** No sweep needed. Rejected: the dispatcher would need the refresh token, the client secret and a write path.
- **A vendor or shared token broker.** Rejected by the same reasoning as ADR-0169: provider boundaries live in domain-owned ports and outbox, with no shared production gateway.

## Open questions for the owner

Each has a recommendation; none is taken.

| #   | Question                                                                | Options                                                                                                                    | Recommendation                                                                                |
| --- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Q1  | Which DB principal runs exchange and refresh?                           | (a) new `awcms_social_token` role; (b) `awcms_app` as a named exception; (c) widened `awcms_social_dispatch`               | (a). (c) is refused. (b) only if the owner accepts one fewer role against a much wider login. |
| Q2  | What happens to the user token?                                         | (a) in memory only, discarded at once; (b) stored encrypted so Page tokens can be re-derived                               | (a). The cost is re-authorisation when a Page token dies.                                     |
| Q3  | Page granularity                                                        | (a) one connection per Page; (b) one connection, many Pages                                                                | (a).                                                                                          |
| Q4  | Who owns the provider app?                                              | (a) platform-owned only; (b) platform default plus tenant BYO later; (c) tenant-owned only                                 | (a) now, (b) as a later ADR.                                                                  |
| Q5  | Where does the app secret live and how is it rotated?                   | (a) environment of the two token jobs only, dual-value rotation; (b) a KMS adapter                                         | (a); a KMS adapter is a separate decision for the whole key ring.                             |
| Q6  | May the publishing app require `appsecret_proof`? (needs verification)  | (a) no, the setting stays off and the dispatcher never holds the secret; (b) yes, and the dispatcher gets the secret       | (a). (b) reopens H1.                                                                          |
| Q7  | Refresh windows and cron cadence                                        | proposals above (14 days / hourly retry for 60-day tokens; half-life for 1h and 24h tokens)                                | Accept as proposals; fix after a measured baseline, not before.                               |
| Q8  | Where does the connector code live?                                     | (a) `social_publishing/infrastructure` for provider I/O, grants owned by `channel_accounts`; (b) all in `channel_accounts` | (a): provider knowledge belongs to the connector, the control plane stays provider-neutral.   |
| Q9  | Window before an unclaimed Page connection is revoked                   | 1 hour, 24 hours, 7 days                                                                                                   | 24 hours.                                                                                     |
| Q10 | Is the Meta app review and business verification a hard gate for #1146? | (a) yes, recorded in `omnichannel-foundation.md`; (b) no                                                                   | (a): a flag-off connector needs no review; leaving the flag does.                             |

### Owner decisions, 2026-12-01

Keputusan pemilik 2026-12-01 (owner dialogue, recorded by the orchestrator on PR #1575). The option analysis above is kept as the record of what was weighed.

- **Q1:** Keputusan pemilik 2026-12-01: recommendation accepted, (a) a new `awcms_social_token` role; `awcms_app` and a widened `awcms_social_dispatch` are not used.
- **Q2:** Keputusan pemilik 2026-12-01: recommendation accepted, (a) the user token lives in memory only and is discarded at once.
- **Q3:** Keputusan pemilik 2026-12-01: recommendation accepted, (a) one connection per Page.
- **Q4:** Keputusan pemilik 2026-12-01: recommendation accepted, (a) platform-owned app now; tenant BYO is a later ADR.
- **Q5:** Keputusan pemilik 2026-12-01: recommendation accepted, (a) the app secret lives in the environment of the two token jobs only, with dual-value rotation.
- **Q6:** Keputusan pemilik 2026-12-01: `appsecret_proof` stays OFF for the publishing app, so the dispatcher never holds the app secret. The app setting must be verified before #1146.
- **Q7:** Keputusan pemilik 2026-12-01: 14 days and hourly retry are the initial values, **configurable**, to be reviewed after a measured baseline.
- **Q8:** Keputusan pemilik 2026-12-01: recommendation accepted, (a) provider I/O in `social_publishing/infrastructure`, grants owned by `channel_accounts`.
- **Q9:** Keputusan pemilik 2026-12-01: recommendation accepted, 24 hours.
- **Q10:** Keputusan pemilik 2026-12-01: Meta app review plus business verification is a **hard gate** before #1146 and #1147 are production-ready.

## Implementation status (slice S3, Issue #1473)

S1 (the role, `sql/478`, `sql/479`) and S2 (the exchange job, `sql/482`) are merged. **S3** adds the refresh job `social-publishing:token-refresh` and `sql/670`. Where the build differs from section 4 as written, and why:

- **The swap is one statement, not "insert, repoint, delete".** Two statements leave the role unable to see, so to delete, the old token once the pointer moved (the row is no longer visible through it). The new token is inserted, then a writable CTE repoints the connection and deletes the old ciphertext (the technique `sql/482` uses for the unclaimed sweep). `completeRefresh` is that single implementation for `awcms_app` and for the role; `sql/670` requires the role's pointer moves to be the completion of a LEASED refresh (the lease taken, released in the same step, the failure count reset, a new access token, any new expiry ahead). That is defence in depth against a BUGGY job, not a bound on a compromised one: the role can take its own lease and then move the pointer, which stays the residual risk of section 1.
- **A grant that cannot be refreshed ends (`expired`) but its accounts are not degraded.** The role has no account write (a reviewed definer would be needed, as `sql/426`); the dispatcher already refuses a grant that is not `active`. Left to the owner, recorded in the module README as an open decision.
- **The attempt cap covers the refresh window.** Section 4 says "retrying hourly with the existing exponential back-off"; the existing cap of five failures would end every 60-day grant after a one-hour provider outage, so `failRefresh` takes the retry interval and a cap of window divided by interval (336 for 14 days and hourly). Both values stay configurable (Q7, `SOCIAL_TOKEN_REFRESH_WINDOW_DAYS`, `SOCIAL_TOKEN_REFRESH_RETRY_MINUTES`).
- **A routine refresh success is counted, not audited; only failures and ended grants write rows.** Section 4 lists audit at `info` for activation and `warning` for refresh failure and forced re-authorisation; a one-hour provider would write a row per connection per hour.
- **Metrics:** only `provider_call_http_class_total` (Issue #1412) is wired, on the refresh job's HTTP. The outcome and days-to-expiry series need the closed metric vocabulary extended and reviewed, and the 7-day warning is the operator status (S4).
- **No refresher is registered.** Facebook Page tokens have no refresh; the connector issues register theirs, each with a per-provider scope allow-list (audit L4), enforced on both sides of the call (a grant outside the list is not extended; a refreshed token whose scopes differ from the stored set is discarded).
