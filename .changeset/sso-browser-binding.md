---
"awcms": patch
---

hardening(identity_access): an SSO sign-in or link now completes only in the browser that started it. `start` and `link` set a random, HttpOnly, SameSite=Lax `awcms_sso_binding` cookie scoped to the provider's callback path and living as long as the request, and store `state` as a keyed hash under that value (`hashOAuthStateBound`); the callback reads and clears the cookie and finds the request only with it, so a callback URL opened in another browser is answered `SSO_OAUTH_STATE_INVALID` and leaves the request unconsumed. No schema or API shape change. A sign-in that was already in flight when this is deployed (10 minutes at most) has to be started again.
