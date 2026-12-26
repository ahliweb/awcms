---
"awcms": patch
---

hardening(ui): a form submitted before its page script has run no longer puts its fields in the address.

Every form that a page script sends now declares `method="post"`. On `/login`, `/register`, `/forgot-password`, `/reset-password` and `/accept-invitation` the content security policy is `form-action 'none'`, so the browser sends nothing and keeps what was typed; with scripting switched off these pages do nothing when submitted, as before they could not complete without script either. An admin screen submitted early posts to itself and is shown again with the fields empty; a browser that sends no `Sec-Fetch-Site` header, behind a TLS-terminating proxy, gets `403 Cross-site POST form submissions are forbidden` instead, and nothing is changed either way.

A derived application that adds a form must give it `method="post"`, or list it as a native GET form in `tests/form-post-method.test.ts`. A form with an `action` added to one of the five pages above would be blocked.
