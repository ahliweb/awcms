-- Issue #1745, ADR-0186 section 5 (slice S1): the permission that mints a
-- link to a private media object.
--
-- `media_library.media.read` is NOT enough, and that is the whole reason this
-- row exists: `read` gates `GET /api/v1/media/objects`, a metadata surface
-- that is public-facing and satisfiable by a machine credential (`sql/152`
-- already records it). A permission that is safe to hand a machine for
-- reading metadata must not also mint a link that serves private bytes.
-- Minting such a link is a different and higher-value capability, so a
-- machine credential holds it only if someone grants it on purpose.
--
-- ## Seeding: the `sql/152` precedent, with NO backfill
--
-- A tenant-scope row (the default `scope = 'tenant'`): a NEW tenant's `owner`
-- role receives it through `createTenantWithOwner`'s blanket grant of every
-- tenant-scope permission; no other role receives it by default, and no
-- EXISTING tenant's owner is backfilled (owner decision 4 of ADR-0186).
-- `bun run identity-access:permissions:backfill` is the deliberate, auditable
-- path for an existing tenant that wants it.
--
-- The endpoint that enforces it (`POST /api/v1/media/objects/{id}/download-url`)
-- arrives in slice S2; until then the permission is declared and seeded, and
-- the enforcement gate records the absence as an exception naming ADR-0186.
INSERT INTO awcms_permissions (module_key, activity_code, action, description)
VALUES
  ('media_library', 'media', 'download',
   'Mint a short-lived link to the bytes of a private media object')
ON CONFLICT (module_key, activity_code, action) DO NOTHING;
