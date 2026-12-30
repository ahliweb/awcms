---
"awcms": patch
---

Deletion by age now keeps the form drafts an account created, the invitation it accepted and the registration request it was created from while that person's processing is restricted (ADR-0203, Refs #2463). Invitations nobody accepted and requests without an account hold only an address and are purged as before. Migration `sql/1290` lets the worker read the accepting account of an invitation.
