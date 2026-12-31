-- Issue #2437 (ADR-0209). An account whose identity has no principal keeps its
-- password on the identity, where the triggers of sql/1370 do not see a change.
-- The writers of today all make the link, so this links what is left, as sql/112
-- did, with its rules:
--
--   * two identities of one tenant with one address stop the migration, because
--     only a person can say which account is whose
--   * one address in several tenants is one person (ADR-0085)
--
-- The id of a new principal is the lowest id of the identities it joins, not a
-- random one: a backup from before this file, restored and then migrated, gets
-- the same id as the database the list was written from.
--
-- Cross-tenant, so FORCE is off for these statements. A failure rolls the whole
-- file back. Without an unlinked identity nothing changes.

ALTER TABLE awcms_identities NO FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  collisions bigint;
BEGIN
  SELECT count(*) INTO collisions
  FROM (
    SELECT 1
    FROM awcms_identities
    GROUP BY tenant_id, lower(btrim(login_identifier))
    HAVING count(*) > 1 AND bool_or(principal_id IS NULL)
  ) AS c;

  IF collisions > 0 THEN
    RAISE EXCEPTION
      'awcms_identities: % address(es) belong to more than one account of one tenant, and not all of them are linked to a principal. Run `bun run identity:principals:preflight` for the report and decide which account is the person before this migration runs.',
      collisions;
  END IF;
END
$$;

INSERT INTO awcms_principals (id, email_normalized)
SELECT min(i.id::text)::uuid, lower(btrim(i.login_identifier))
FROM awcms_identities i
WHERE i.principal_id IS NULL AND btrim(i.login_identifier) <> ''
GROUP BY lower(btrim(i.login_identifier))
ON CONFLICT (email_normalized) DO NOTHING;

UPDATE awcms_identities i
SET principal_id = p.id
FROM awcms_principals p
WHERE p.email_normalized = lower(btrim(i.login_identifier))
  AND i.principal_id IS NULL;

ALTER TABLE awcms_identities FORCE ROW LEVEL SECURITY;
