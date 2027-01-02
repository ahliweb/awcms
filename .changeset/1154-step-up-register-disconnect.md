---
"awcms": minor
---

security(channel-accounts): registering and disconnecting an account require step-up (#1154).

`POST accounts`, `POST accounts/{id}/disconnect`, `DELETE accounts/{id}` and `POST connections/{id}/revoke` and `PATCH accounts/{id}` with a `status` (a rename alone is not affected) under `/api/v1/channel-accounts` now answer `403 STEP_UP_REQUIRED` to a person who has an MFA factor and no fresh step-up, and write nothing. A person with no factor is not affected. The admin screens ask for the authenticator code in the form.
