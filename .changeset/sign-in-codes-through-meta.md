---
"awcms": minor
---

feat(whatsapp_delivery): one-time codes can go out through Meta (Issue #2254). The request carries the code in the body and in the copy button, as Meta asks. A `security` template with a `providerTemplate` needs exactly one secret variable, and a code may have up to 15 characters. Changed: a code without an approved template is refused through a tenant-owned Meta number, also inside an open 24-hour window, where it used to go out as free text. Meta's error 131009 no longer bans the recipient; bans it made earlier stay until an operator lifts them (`DELETE /api/v1/whatsapp/suppressions/{id}`). Deploy the web app and the jobs together.
