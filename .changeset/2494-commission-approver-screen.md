---
"awcms": minor
---

Approvers can see and decide the commission steps that wait on a restriction of processing at `/admin/hr/commission-holds` (Issue #2494). The screen uses the permissions and office rule of the existing routes and warns about waiting requests that no published rule covers and about an intake queue close to its cap. `POST /api/v1/hr-commission/rules/{id}/retire` now also answers `waitingRequestsWithoutRule`.
