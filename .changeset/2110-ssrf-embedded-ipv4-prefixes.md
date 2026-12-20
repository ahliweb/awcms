---
"awcms": patch
---

hardening(auth): the SSRF guard now decodes the IPv4 address embedded by the local-use NAT64 (`64:ff9b:1::/48`), 6to4 (`2002::/16`) and Teredo (`2001::/32`) IPv6 prefixes and refuses the address when that IPv4 is private, loopback, link-local or metadata (Issue #2110, ADR-0028 addendum). An address embedding a public IPv4 is treated as before.
