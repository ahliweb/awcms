---
"awcms": patch
---

hardening(edge-cache): the Varnish overlay is published on loopback, purge keys match literally, and the purge token has a minimum length.

Operators who use the Varnish overlay (`infra/varnish/`):

- Port 8080 is now published on `127.0.0.1` only. When the TLS terminator runs on another host, or in another container (also on this host) that reaches Varnish through a host address, check its upstream and set `VARNISH_PUBLISH_ADDRESS` to that private address before recreating the container. A terminator on the same Docker network (`http://varnish:80`) is not affected.
- `bun run config:validate` now fails when `EDGE_CACHE_PURGE_TOKEN` is set and shorter than 32 characters. Generate one with `openssl rand -hex 32` and set the same value on the application and on the cache.
- Keep `/__edge-cache-purge` and the `BAN` method out of the public router. The address list in the VCL cannot tell callers behind a proxy apart.
- Recreate the Varnish container so that it loads the new VCL: a dot in a purge key no longer matches any other character.
