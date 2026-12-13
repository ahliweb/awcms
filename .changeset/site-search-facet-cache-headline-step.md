---
"awcms": patch
---

perf(site-search): public search no longer runs `ts_headline` over every matching document. The ranking query returns ids and ranks for the page (plus the one lookahead row), and a second query builds the snippet for the page rows only, with the same tenant predicate and tsquery. Facet counts (`countSearchFacets`) are also reused for 30 seconds in a bounded per-process cache whose key starts with the tenant and carries locale, query, type filter, term filters and the admitted-type allow-list; index writes in the same process drop that tenant's entries, and another process sees an index change within the TTL. Results, ordering, cursors and the response shape are unchanged. Issue #1980.
