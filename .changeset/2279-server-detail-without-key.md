---
"awcms": patch
---

fix(omes-control): a server opens while its worker has no key yet. Issuing an enrollment token creates an enrollment without a public key, and the server detail failed on it: the screen said that the console could not be loaded, and `GET /api/v1/omes/servers/{id}` answered 404 for a server that exists. The detail now gives `publicKeyFingerprint: null` for such an enrollment, as the enrollment list already did. An enrolled worker is also marked green there, which it never was.
