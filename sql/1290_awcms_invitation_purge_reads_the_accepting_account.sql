-- Issue #2463 (ADR-0203): the deletion of old invitations keeps the accepted
-- invitation of a person whose processing is restricted, or asked to be. The
-- account that accepted it is the only tie to a person, so
-- `data-lifecycle:archive-purge` (role awcms_worker) has to read that column.
--
-- Additive: one column grant. The worker already reads what the rest of the
-- condition names: the account (sql/302), the profile of an identity (sql/304),
-- the request ledger (sql/129) and the open restrictions (sql/1233). Still no
-- address, name or token of an invitation.

GRANT SELECT (accepted_tenant_user_id) ON awcms_invitations TO awcms_worker;
