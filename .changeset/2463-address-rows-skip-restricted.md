---
"awcms": patch
---

Deletion by age now also keeps an invitation nobody accepted and a registration request without an account while their address is a login or email identifier of a person whose processing is restricted (ADR-0203, Refs #2463). A changed address is missed and a shared address is kept longer. Migration `sql/1300` lets the worker read the invited address.
