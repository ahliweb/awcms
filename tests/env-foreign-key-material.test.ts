/**
 * Issue #1829 (residuals of audit F-3 of #1775): a ring must not share a key with
 * ANY secret, and the secret must be recognised whatever form it is written in.
 *
 *   1. Key and credential material was declared without `secret: true`
 *      (`PUSH_VAPID_PRIVATE_KEY`, the FCM service account, the WhatsApp
 *      tokens), so the derived foreign-secret list never contained it.
 *   2. `keyMaterialOf` read a variable as base64 only, so the same bytes written
 *      as HEX, or a free-text token reused as a ring key, were invisible.
 *
 * Pure: no database, no network.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  emailRecipientForeignKeyVariables,
  emailRecipientKeyProblems,
  foreignKeyMaterialOf,
  keyMaterialOf
} from "../scripts/validate-env";
import { RULES } from "../scripts/lib/env-rules";

const MARKED = [
  "PUSH_VAPID_PRIVATE_KEY",
  "PUSH_FCM_CREDENTIALS_BASE64",
  "WHATSAPP_FONNTE_TOKEN",
  "WHATSAPP_META_ACCESS_TOKEN"
] as const;

const conflicts = (env: Record<string, string>, other: string): boolean =>
  emailRecipientKeyProblems(env).some((problem) => problem.includes(other));

describe("key and credential material is declared secret", () => {
  test("each rule is `secret: true` and therefore a foreign secret of every ring", () => {
    const foreign = emailRecipientForeignKeyVariables();

    for (const name of MARKED) {
      const rule = RULES.find((candidate) => candidate.name === name);

      expect(rule, name).toBeDefined();
      expect(rule!.secret, name).toBe(true);
      expect(foreign, name).toContain(name);
    }
  });

  test("a PUBLIC value is not marked (it is not a secret and must not trip the placeholder rule)", () => {
    for (const name of ["PUSH_VAPID_PUBLIC_KEY", "TURNSTILE_SITE_KEY"]) {
      const rule = RULES.find((candidate) => candidate.name === name);

      expect(rule?.secret, name).not.toBe(true);
    }
  });
});

describe("the foreign secret is read in every form it can be written", () => {
  const bytes = randomBytes(32);
  const ring = `k1:${bytes.toString("base64")}`;

  test("a HEX secret holding the ring's own bytes is a conflict (it was invisible)", () => {
    const env = {
      EMAIL_RECIPIENT_HASH_KEYS: ring,
      PUSH_VAPID_PRIVATE_KEY: bytes.toString("hex")
    };

    // The base64-only reading misses it ...
    expect(
      keyMaterialOf(env, "PUSH_VAPID_PRIVATE_KEY").some((material) =>
        material.equals(bytes)
      )
    ).toBe(false);
    // ... the foreign-side reading finds it, and so does the ring check.
    expect(
      foreignKeyMaterialOf(env, "PUSH_VAPID_PRIVATE_KEY").some((material) =>
        material.equals(bytes)
      )
    ).toBe(true);
    expect(conflicts(env, "PUSH_VAPID_PRIVATE_KEY")).toBe(true);
  });

  test("a free-text token reused as the ring's key (base64 of its raw bytes) is a conflict", () => {
    const token = "A".repeat(16) + "b".repeat(16);
    const env = {
      EMAIL_RECIPIENT_HASH_KEYS: `k1:${Buffer.from(token, "utf8").toString("base64")}`,
      WHATSAPP_META_ACCESS_TOKEN: token
    };

    expect(conflicts(env, "WHATSAPP_META_ACCESS_TOKEN")).toBe(true);
  });

  test("a base64url secret (a VAPID `d`) is still a conflict, and the base64 form is unchanged", () => {
    const env = {
      EMAIL_RECIPIENT_HASH_KEYS: ring,
      PUSH_VAPID_PRIVATE_KEY: bytes.toString("base64url")
    };

    expect(conflicts(env, "PUSH_VAPID_PRIVATE_KEY")).toBe(true);
    expect(
      conflicts(
        { EMAIL_RECIPIENT_HASH_KEYS: ring, WHATSAPP_FONNTE_TOKEN: ring },
        "WHATSAPP_FONNTE_TOKEN"
      )
    ).toBe(true);
  });

  test("a secret of unrelated bytes, in any form, is not a conflict", () => {
    const other = randomBytes(32);

    for (const value of [
      other.toString("hex"),
      other.toString("base64"),
      other.toString("base64url"),
      "short-token"
    ]) {
      expect(
        conflicts(
          {
            EMAIL_RECIPIENT_HASH_KEYS: ring,
            PUSH_VAPID_PRIVATE_KEY: value
          },
          "PUSH_VAPID_PRIVATE_KEY"
        ),
        value
      ).toBe(false);
    }
  });

  test("`keyMaterialOf` itself still returns one entry per ring entry (its other callers rely on it)", () => {
    const a = randomBytes(32).toString("base64");
    const b = randomBytes(32).toString("base64");

    expect(keyMaterialOf({ X: `k1:${a},k2:${b}` }, "X")).toHaveLength(2);
    expect(keyMaterialOf({ X: a }, "X")).toHaveLength(1);
    expect(keyMaterialOf({}, "X")).toHaveLength(0);
  });
});
