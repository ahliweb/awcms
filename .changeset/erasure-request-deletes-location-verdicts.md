---
"awcms": minor
---

A granted erasure request deletes the person's location verdicts, and location evidence can be switched on again (#2402; ADR-0138, ADR-0142 and ADR-0108 amendments).

- Approving a `full` erasure request deletes every location verdict of the person, for all their employments, in the same transaction. The clock-ins stay. The response and the audit row name the table and the number of rows.
- A legal hold on `hr_workforce.attendance_location_evidence` or on the whole tenant now answers the approval of a person with verdicts with `409 ERASURE_BLOCKED`: nothing is erased and the request stays pending. A hold covers the table, not one person.
- **Every location evidence switch that is stored as on is turned off once at this upgrade (`sql/1161`).** The DPIA reference, the notice and the work sites are kept. An authorized person turns the switch on again.
- The stored response of a clock-in holds no verdict. A replay of the same key answers with the same status and fields, and `locationVerdict` is what is on record at that moment: `null` once it is erased or aged out. `sql/1162` removes the verdict from the responses stored before the upgrade, so this also holds for their keys.
- `subjectVia` with `erasure: "hard_delete"` is allowed when the module has its own `eraser` (module contract 4.31.0).
- `security:readiness` has a new critical check of the two database functions and their owner roles.

**Upgrade order.** Run `bun run db:migrate` before the new code starts. Otherwise a tenant whose switch is stored as on records verdicts again until the migration has run.

**Which tenants were switched off?** The migration writes no audit row, and `bun run db:migrate` does not print the count that the migration raises as a notice. Run this query at once after the migration, with a connection that is not bound by row security, and keep the result. A tenant drops out as soon as somebody changes its settings.

```sql
SELECT s.tenant_id
FROM awcms_hr_geolocation_settings s
JOIN awcms_schema_migrations m
  ON m.migration_name = '1161_awcms_hr_geolocation_switch_off_once.sql'
 AND m.executed_at = s.updated_at
WHERE NOT s.enabled AND s.updated_by IS NULL;
```

**Rollback.** Set `erasureLinked` to `false` in `hr-geolocation-availability.ts`: the feature is blocked again and nothing is recorded. Deleted verdicts do not come back, and a switch that `sql/1161` turned off stays off.
