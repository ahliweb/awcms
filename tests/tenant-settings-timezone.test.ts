/**
 * `PATCH /api/v1/settings` accepts only a time zone this runtime knows. The
 * route answers an invalid result with `400 VALIDATION_ERROR`.
 */
import { describe, expect, test } from "bun:test";

import { validateUpdateTenantSettingsInput } from "../src/modules/tenant-admin/domain/settings-validation";

describe("tenant settings time zone", () => {
  test("an unknown zone is refused", () => {
    for (const timezone of [
      "Mars/Olympus",
      "WIB",
      "not a zone",
      "a".repeat(65)
    ]) {
      const result = validateUpdateTenantSettingsInput({ timezone });

      expect(result.valid).toBe(false);
      expect(!result.valid && result.errors.map((e) => e.field)).toEqual([
        "timezone"
      ]);
    }
  });

  test("a known zone is accepted as written, without surrounding spaces", () => {
    for (const timezone of ["Asia/Jakarta", " asia/pontianak ", "UTC"]) {
      expect(validateUpdateTenantSettingsInput({ timezone })).toEqual({
        valid: true,
        value: { timezone: timezone.trim() }
      });
    }
  });
});
