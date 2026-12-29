---
"awcms": patch
---

ci(edge-cache): CI now runs `infra/varnish/default.vcl` in the pinned Varnish image (`bun run edge-cache:vcl:smoke`) and checks what is cached and what a purge removes. The image and the cache rules do not change.
