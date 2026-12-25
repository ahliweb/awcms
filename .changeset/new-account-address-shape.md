---
"awcms": patch
---

fix(auth): an invitation or a registration needs an address that mail can reach (#2260)

- `name.@example.com`, `name..x@example.com`, `<name@example.com>` and `name@example.com;` were accepted, although none of them is a mail address. The domain has to contain a dot as well, so a new account can no longer use `name@localhost`.
- The forms of `/admin/invitations` and `/register` point at the field and say what is wrong.
- Only new addresses are checked. Password recovery and accounts that already have such an address do not change.
