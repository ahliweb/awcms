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

  test("the stored value can be sent back, another unknown one cannot", () => {
    expect(
      validateUpdateTenantSettingsInput(
        { timezone: "Mars/Olympus" },
        "Mars/Olympus"
      )
    ).toEqual({ valid: true, value: { timezone: "Mars/Olympus" } });
    expect(
      validateUpdateTenantSettingsInput(
        { timezone: "Mars/Phobos" },
        "Mars/Olympus"
      ).valid
    ).toBe(false);
  });

  // What the pinned Bun's time zone data accepts: an old alias, a fixed-offset
  // zone and a bare offset.
  test("aliases and offsets are accepted", () => {
    for (const timezone of ["Asia/Calcutta", "Etc/GMT-7", "+07:00"]) {
      expect(validateUpdateTenantSettingsInput({ timezone })).toEqual({
        valid: true,
        value: { timezone }
      });
    }
  });
});
