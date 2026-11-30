---
"awcms": patch
---

security(crypto): AES-GCM decipher for field encryption and MFA secrets now pins `authTagLength` to 16 bytes in the `createDecipheriv` call itself (Issue #1548). Not exploitable before: field-encryption already rejected any other tag length, and Bun rejects non-16-byte GCM tags at runtime (Node does not, which is why the option matters). No format change; existing ciphertext decrypts as before. The two matching OpenGrep baseline entries (`gcm-no-tag-length`) are removed; the three other baselined call sites (`sso-credential-crypto`, `secure-url-params`, `comments/subscriber-crypto`) are untouched.
