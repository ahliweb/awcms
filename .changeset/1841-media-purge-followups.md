---
"awcms": patch
---

media_library: follow-ups of the independent audit of the registry purge (#1840). New `sql/920`: the `awcms_worker` status guard now also binds the age of an upload session, so the role can fail only a `pending_upload`/`uploaded` row created more than one hour ago (it could fail a running session before). The job reads `NEWS_MEDIA_R2_PENDING_TTL_MINUTES` as at least 65. `security:readiness` pins the new guard body exactly, probes the age bound, and now names every skipped worker-role probe in its evidence. A second reference-catalogue gate is based on callers of `isMediaReferenceSafe`/`resolveMediaReferences`, the name heuristic is wider, and the `modules:table-writes:check` exception for the media-registry probe is scoped to its one file.
