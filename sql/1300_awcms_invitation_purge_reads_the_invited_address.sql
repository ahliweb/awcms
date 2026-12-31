-- Issue #2463 (ADR-0203): an invitation nobody accepted names no account, only
-- an address. `data-lifecycle:archive-purge` (role awcms_worker) keeps it while
-- the address is a login or email identifier of a person whose processing is
-- restricted, or asked to be (owner decision of 30 December 2026).
--
-- Additive: one column grant. The worker already reads what the rest of the
-- condition names: the login identifier (sql/304), the open restrictions
-- (sql/1233) and the email identifiers (sql/1280, with its RESTRICTIVE policy).
-- Registration requests need no grant: the worker reads that table (sql/074).
-- Still no name or token of an invitation.

GRANT SELECT (login_identifier) ON awcms_invitations TO awcms_worker;
