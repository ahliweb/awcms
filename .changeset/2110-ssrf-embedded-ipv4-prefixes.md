---
"awcms": patch
---

hardening(auth): the SSRF guard now refuses the local-use NAT64 prefix `64:ff9b:1::/48` outright (the embedded IPv4 position depends on the operator's prefix length, so it cannot be decoded reliably) and decodes the IPv4 embedded by 6to4 (`2002::/16`) and Teredo (`2001::/32`, server and client), refusing the address when that IPv4 is private, loopback, link-local or metadata (Issue #2110, ADR-0028 addendum). An address embedding a public IPv4 through 6to4 or Teredo is treated as before.
