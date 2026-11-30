---
"awcms": patch
---

security(crypto): AES-GCM decipher for field encryption, MFA secrets, SSO client secrets, secure URL params and comments subscriber tokens now pins `authTagLength` to 16 bytes in the `createDecipheriv` call itself (Issue #1548). Not exploitable before: field-encryption already rejected any other tag length, and Bun rejects non-16-byte GCM tags at runtime (Node does not, which is why the option matters). No format change; existing ciphertext decrypts as before. All five `gcm-no-tag-length` OpenGrep baseline entries are removed (`field-encryption`, `mfa-secret-crypto`, `sso-credential-crypto`, `secure-url-params`, `comments/subscriber-crypto`).
