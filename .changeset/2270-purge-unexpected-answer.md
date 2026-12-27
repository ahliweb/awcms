---
"awcms": patch
---

fix(edge-cache): a purge answer that the bundled VCL never gives, such as the 404 of a wrong `EDGE_CACHE_PURGE_ENDPOINT`, now holds the queue: no attempt is counted, the job exits 1 and reports `varnishHalt=unexpected`. Before, one run parked every waiting row in `failed`. Only a 400 (a bad key) still parks its row.
