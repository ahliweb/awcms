---
"awcms": patch
---

After a restore, an account whose second factor changed after the backup now has
to enroll a new factor before it is signed in (#2437, ADR-0209), also through
single sign-on and whatever the tenant's MFA policy says. Sign-in answers
`MFA_ENROLLMENT_REQUIRED` with an enrollment grant, or `403 MFA_DISABLED` where
`AUTH_MFA_ENABLED` is off. Migration `sql/1420` adds the column that holds the
requirement; apply it before `erasures:replay`.
