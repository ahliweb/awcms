---
"awcms": minor
---

hardening(tenant-domain): a hostname belongs to the tenant that proved it, not to the first one that added it

- A domain that is waiting for verification, or that failed it, no longer keeps other tenants from adding the same hostname. Whoever proves control of the DNS zone gets it. A verified domain still belongs to one tenant, also while it is suspended.
- `POST /api/v1/tenant/domains` answers `409 HOSTNAME_CONFLICT` only when this tenant already has the hostname. It no longer shows that another tenant has it.
- `POST /api/v1/tenant/domains/{id}/verify` can now answer `409 HOSTNAME_CONFLICT`, when the hostname is verified elsewhere. Nothing is changed then. It is audited, and the server log line `tenant_domain.verification_conflict` tells the operator.
- A mapping that `PATCH` sets to `pending_verification` or `failed` loses its `verifiedAt`, and holds the hostname again only after a new proof. Pausing an active mapping keeps it.
- Migration `sql/1040` replaces one unique index by two and narrows the host lookup function to active domains. Existing domains need no change. Run it before the new release starts, and do not leave either one running without the other: adding a hostname can then answer 500.
