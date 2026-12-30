---
"awcms": minor
---

`/admin/channel-accounts` has a "Connect" button for a provider whose publishing OAuth connector is installed, for a person who may register accounts. The OAuth callback now answers a browser page load with `303` to the screen and one result code (`?connect=pending|denied|invalid|unavailable`); other callers get the same JSON as before. The provider table also reports an installed connector as installed (it never did).
