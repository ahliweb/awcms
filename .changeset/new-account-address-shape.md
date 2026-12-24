---
"awcms": patch
---

fix(auth): an invitation or a registration with an address that mail cannot reach is refused at once, not after its mail has failed (#2260)

- `name.@example.com`, `name..x@example.com`, `<name@example.com>`, `name@example.com;` and `name@example` were accepted. The mail then failed in the queue, and the person never heard anything.
- Only new addresses are checked. Password recovery and accounts that already have such an address do not change.
