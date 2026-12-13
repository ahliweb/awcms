---
"awcms": patch
---

hardening(identity_access): looking up a session credential that matches no row now costs one read and no write. `resolveActiveSession` reads `sessionCredentialCurrent` as a column of the same statement instead of a filter, so a credential with no row returns at once, and only a row that is no longer current (idle, or behind its principal's credential epoch) goes on to the bounded `revokeIfIdle` stamp. Whether a session is accepted or refused, and when an idle one is stamped revoked, is unchanged.
