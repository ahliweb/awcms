-- The scheduled publish job asks for a purge of the page cache itself.
--
-- `blog:publish:scheduled` publishes and withdraws articles, and with
-- `EDGE_CACHE_MODE` on or auto it queues a purge in the same transaction, as
-- every other change of content does. sql/068 left INSERT out for
-- `awcms_worker` ("enqueueing is the application's job, in the content
-- transaction"), but for a scheduled article this job IS that transaction. So
-- with a separate worker login the insert failed with "permission denied"
-- (42501), the transaction rolled back, due articles were not published and
-- articles past their end time stayed public.
--
-- Only the three columns that `enqueueEdgeCachePurge` fills. The rest keeps its
-- default, so a request always starts as `pending` with no attempt. The tenant
-- isolation policy of sql/070 is FORCEd and refuses another tenant.
-- Forward-only; sql/068 is applied and is not edited.
GRANT INSERT (tenant_id, surrogate_key, reason)
  ON awcms_edge_cache_purges TO awcms_worker;
