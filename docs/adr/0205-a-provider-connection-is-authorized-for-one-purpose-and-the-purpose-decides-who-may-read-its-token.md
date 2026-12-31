🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0205-a-provider-connection-is-authorized-for-one-purpose-and-the-purpose-decides-who-may-read-its-token.id.md)

# ADR-0205 — A provider connection is authorized for one purpose, and the purpose decides who may read its token

- **Status:** Proposed
- **Date:** 2026-12-28
- **Decision makers:** the owner for the four decisions marked below (27 December 2026, issue #2358); the rest is not accepted yet.
- **Related:** Issue #2358; [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) (sections 2, 3 and 5), [ADR-0174](0174-social-token-ingress-runs-as-its-own-database-role-derives-one-least-privilege-token-per-page-and-discards-the-user-token.md) (the token jobs).

## Context

Tenants want to answer messages and comments of their social accounts. The
connection that exists today was built to publish. It does not say what the
person authorized, so:

- the publisher could read any social token whose account carries a `publish`
  grant, and that grant was a line somebody typed;
- the scopes a person granted were stored and never read again;
- an Instagram or Page account never became `connected`, and an account whose
  authorization ended could not get a new one.

## Decision

1. **One connection, one purpose** (`sql/1110`): `publishing` or
   `conversation`. It is chosen at `oauth/start` (default `publishing`), copied to
   the connection, and never changes; triggers hold that for every database role.
   Every connection that existed before is a publishing one.
2. **The purpose decides which job reads the token.** The publisher
   (`awcms_social_dispatch`) sees publishing connections only, the reply role
   (`awcms_channel_reply`) conversation connections only.
3. **An account may have two connections, one per purpose** (owner). The second
   one is a later slice. Until it lands, an account keeps the purpose
   it was registered for, and a connection of the other purpose is refused.
4. **The provider app belongs to the tenant** for Instagram, Facebook and TikTok,
   and to the deployment for YouTube (owner). This replaces ADR-0174 Q4 for
   conversation connections. The owner decided on 31 December 2026 that the app
   secret is stored encrypted in the database, entered by the tenant in the admin
   screen, and readable by the token job only. `sql/1410` stores it in the channel
   secret vault (purpose `provider_app_secret`) and
   `PUT`/`DELETE /provider-apps/{provider}` writes and removes it. The admin
   screen and the connectors that use the app come with later slices.
5. **A capability needs the scopes the person granted.** On a conversation
   connection `reply`, `dm`, `comments` and `inbound` are refused with
   `SCOPE_NOT_GRANTED` when the scopes are missing, when it is recorded and again
   at each use. A publishing connection never carries these four, for any of the
   six social providers; a conversation connection never carries `publish`. The server writes the scope fingerprint as evidence, not the person.
   TikTok, Threads and LinkedIn have no scope list yet, so nothing is granted for
   them on a conversation connection.
6. **An answer wider than the request** is handled by purpose. For
   `conversation`, any extra scope ends the grant. For `publishing`, an extra
   scope that reads messages or comments ends it; every other extra one is left
   out of the record, as before. See "Why the wide answer differs".
7. **The callback belongs to the session that started it.** The state holds the
   session id. In any other session, also one of the same person, and for a state
   without one, the answer is the normal `STATE_INVALID` and the person starts
   again.
8. **An account becomes `connected` when the provider named it.** When a person
   registers an account, or points it at a connection, and the subject of the
   active grant is exactly that account, it is connected (`SUBJECT_VERIFIED`). A
   conversation connection without a subject binds nothing. No migration and no
   job connects an account.
9. **An account can be pointed at a new connection** with
   `PUT /accounts/{id}/connection`: same provider, purpose and subject. The old
   connection is ended, unless another live account uses it. An account that had
   been revoked comes back without its capabilities. When the external account is
   held by another tenant, or the connection changed during the call, nothing is
   changed. Naming the current connection again does not repair a degraded account.
10. **Each provider is admitted by its own pull request** (owner), and each
    connector stays switched off until then. YouTube is allowed although its only
    permission for answering also allows uploading and deleting videos (owner); the
    connect screen has to say so. A revoked authorization is shown on the screen
    and sent once by email (choice of the project). TikTok waits until a person has
    read its official pages.

## What happens when an authorization ends (`sql/1111`)

11. **The accounts end with the grant.** When a conversation grant goes from
    `active` to `expired` or `failed`, a trigger sets every connected account on it
    to `degraded` with the reason `AUTHORIZATION_ENDED`. It holds for every
    writer. No other account is used instead (ADR-0148 I5). A publishing grant
    behaves as before.
12. **The reply job can report a refused token.** It may execute one function and
    hands over the id of the secret it used. The function ends the grant only while
    that secret is still the stored one and no refresh is under way, so a report
    that crosses a refresh ends no good grant. A closed reply window, a limit or an
    outage is never reported.
13. **The tokens of a conversation grant that ended are erased** by the token
    exchange job, which runs every minute.
14. **An outage of up to seven days ends no grant that has a refresh token.** The
    refresh job runs every five minutes instead of every hour, because some access
    tokens live for one hour. Connections outside their window are not touched.
15. **The people responsible get one email per grant that ended:** the owners of
    the account, or the person who connected it when it has no owner. A job sends
    it as `awcms_worker`. For that the worker may read the name and the owners of
    an account and who connected it, and may write one column, the stamp that the
    notice was queued. The alternative was the web role; it needs no new grant, but
    the job would then hold a credential that can write every table.

## Why the wide answer differs

The plan was to end every grant whose answer holds a scope nobody asked for. For
a publishing connection that would end grants that work today: a provider can
report scopes the person gave the same app earlier, and Meta adds
`public_profile` by itself. Dropping such a scope from the record does hide
something, because the token still carries it. But the publisher cannot use it to
read messages, unless it is a message or comment scope, and exactly those end the
grant. A conversation connection is new, so nothing breaks by being strict, and
its token is the one that reads private messages.

Ending a grant here does not withdraw it at the provider. The person removes the
app there; the screen and the email say so.

## What the separation does not promise yet

"The publisher never holds a token that reads messages" is checked at one moment:
the exchange, against the scopes the provider reports then. Three gaps remain.

- **A stored publishing token may widen later.** At Meta a permission probably
  belongs to the person and the app, not to one token. If the same app is later
  authorized for conversations, a publishing token stored before may gain the
  right to read messages, and nothing here would notice. **Condition for admitting
  a conversation connector of Meta:** it uses another provider app than the
  publishing one, unless a test with a real account shows that a stored publishing
  token does not widen. A Google connector does not use incremental authorization
  (`include_granted_scopes`).
- **Connections from before `sql/1110` became publishing ones without a check.**
  The scopes of their tokens are not verified. The connectors of this repository
  never asked for a message or comment scope, but nobody asked the provider what
  those tokens carry.
- **TikTok, Threads and LinkedIn have no list of message and comment scopes,** so a
  wider answer to a publishing authorization of theirs is not recognized. The pull
  request that admits their publishing connector adds the list first.

## Consequences

- The migration runs before the new code starts. The new code reads the new
  columns and fails without them (SQLSTATE 42703); the previous release works on
  the migrated database.

- Recording `reply`, `dm`, `comments` or `inbound` on a publishing connection of a
  social provider is refused now, and an existing grant of that
  kind is no longer effective. Only the reply role would use it, and nothing
  composes that role.
- A person who signs in again, switches tenant or renews the session between
  start and callback has to start again.
- During a rollout the previous release still writes publishing connections. Its
  open states have no session, so the new release refuses them.
- The purpose binds the two jobs that USE a token. The web application, the token
  jobs and the key rotation read the tokens of both purposes, as before.
- A compromised job that holds its own role and the key ring can still read the
  tokens of its purpose for every tenant (ADR-0148, section 5). The purpose
  separates the two jobs, not the tenants.

- A compromised reply job can end the grants it can reply from. People then have to
  authorize again. It cannot end a publishing grant.
- When no email can be queued for seven days (no template, no usable address), only
  the screen says that the authorization ended.

## Alternatives

- **One connection with all permissions.** Less to build, but the publisher then
  holds a token that reads messages.
- **A second table for conversation tokens.** Same separation, but every guard of
  the connection table would exist twice.
- **Binding the callback to the person only,** as before. Another session of the
  same person, for example a stolen one, could then complete the flow.

## Still open

- Whether one Meta app may hold both purposes; until a real test answers it, it
  may not (see above). It may also report the permissions given for the other
  purpose, and then a conversation grant ends.
- The Facebook conversation connector has to name `public_profile` in its own
  scope list, because Meta adds it.
- No provider was contacted. The provider facts on issue #2358 were read on
  27 December 2026; a person reads the pages again before this ADR is accepted.
