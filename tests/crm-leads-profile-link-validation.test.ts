import { describe, expect, test } from "bun:test";

import {
  PROFILE_LINK_REMOVE_REASONS,
  validateLinkProfile,
  validateRemoveProfileLink
} from "../src/modules/crm-leads/domain/profile-link";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";

describe("lead profile link validation (Issue #1678)", () => {
  test("accepts exactly a profile id and an evidence id, lowercased", () => {
    const result = validateLinkProfile({
      profileId: ID_A.toUpperCase(),
      evidenceId: ID_B
    });

    expect(result).toEqual({
      valid: true,
      value: { profileId: ID_A, evidenceId: ID_B }
    });
  });

  test("refuses unknown fields, so no name or identifier can ride along", () => {
    for (const extra of ["displayName", "email", "method", "provenanceRef"]) {
      const result = validateLinkProfile({
        profileId: ID_A,
        evidenceId: ID_B,
        [extra]: "x"
      });

      expect(result.valid).toBe(false);
    }
  });

  test("refuses a non-object body and non-UUID ids", () => {
    expect(validateLinkProfile(null).valid).toBe(false);
    expect(validateLinkProfile([ID_A]).valid).toBe(false);
    expect(
      validateLinkProfile({ profileId: "not-a-uuid", evidenceId: ID_B }).valid
    ).toBe(false);
    expect(validateLinkProfile({ profileId: ID_A }).valid).toBe(false);
  });

  test("the removal reason is a closed list", () => {
    for (const reason of PROFILE_LINK_REMOVE_REASONS) {
      expect(validateRemoveProfileLink({ reason }).valid).toBe(true);
    }

    expect(validateRemoveProfileLink({ reason: "because" }).valid).toBe(false);
    expect(validateRemoveProfileLink({}).valid).toBe(false);
    expect(
      validateRemoveProfileLink({ reason: "wrong_person", note: "x" }).valid
    ).toBe(false);
  });
});
