/**
 * Issue #2401 — location evidence cannot run unless a granted erasure request
 * reaches its rows (ADR-0138). The block is a flag in code, checked wherever the
 * switch takes effect. Issue #2402 linked the erasure and opened it; the block
 * itself stays, so that setting the flag to `false` is a complete rollback.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  isGeolocationErasureLinked,
  setGeolocationErasureLinkedForTesting
} from "../src/modules/hr-workforce/domain/hr-geolocation-availability";
import {
  acknowledgeNotice,
  captureLocationEvidence,
  readNoticeStatus,
  writeGeolocationSettings
} from "../src/modules/hr-workforce/application/hr-location-evidence";
import { checkGeolocationSwitchedOn } from "../scripts/security-readiness";
import { listModules } from "../src/modules";

const NOTICE = "00000000-0000-4000-8000-000000000001";
const storedOn = {
  enabled: true,
  accuracy_ceiling_m: 100,
  dpia_reference: "DPIA-1",
  dpia_recorded_on: "2026-10-01",
  notice_id: NOTICE,
  notice_version: 1
};

/** A transaction that answers the settings read and records every statement. */
function fakeTransaction() {
  const statements: string[] = [];
  const tx = async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    statements.push(text);

    if (text.includes("FROM awcms_hr_geolocation_settings s")) {
      return [storedOn];
    }

    return text.includes("awcms_hr_geolocation_notices")
      ? [{ id: NOTICE, version: 1, texts: {}, created_at: new Date(0) }]
      : [];
  };

  return { tx: tx as unknown as Bun.TransactionSQL, statements };
}

const actor = { actorTenantUserId: "actor", correlationId: undefined };
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
});

describe("the flag that says erasure on request is linked", () => {
  test("it is on, and restoring a test override turns it on again", () => {
    expect(isGeolocationErasureLinked()).toBe(true);
    const undo = setGeolocationErasureLinkedForTesting(false);
    expect(isGeolocationErasureLinked()).toBe(false);
    undo();
    expect(isGeolocationErasureLinked()).toBe(true);
  });

  test("it is on only while the evidence has an eraser that deletes it", () => {
    const evidence = listModules()
      .flatMap((module) => module.subjectData ?? [])
      .find(
        (entry) => entry.key === "hr_workforce.attendance_location_evidence"
      );

    expect({
      erasure: evidence?.erasure,
      eraser: evidence?.eraser !== undefined
    }).toEqual({ erasure: "hard_delete", eraser: true });
  });

  test("the stored switch is in effect", async () => {
    const { tx } = fakeTransaction();

    expect(await readNoticeStatus(tx, "tenant", "employment")).toMatchObject({
      enabled: true
    });
  });
});

describe("location evidence while erasure on request is not linked", () => {
  beforeEach(() => {
    restore = setGeolocationErasureLinkedForTesting(false);
  });

  test("turning the switch on is refused and nothing is written", async () => {
    const { tx, statements } = fakeTransaction();
    const result = await writeGeolocationSettings(tx, "tenant", actor, {
      enabled: true,
      accuracyCeilingMeters: null,
      dpiaReference: undefined,
      dpiaRecordedOn: undefined,
      noticeId: undefined
    });

    expect(result).toEqual({
      outcome: "refused",
      reason: "erasure_not_linked"
    });
    expect(statements.join("\n")).not.toMatch(/INSERT|UPDATE/);
  });

  test("a switch stored as on records no verdict", async () => {
    const { tx, statements } = fakeTransaction();
    const captured = await captureLocationEvidence(
      tx,
      "tenant",
      {
        id: "event",
        employmentId: "employment",
        kind: "clock_in",
        source: "self",
        officeId: "office"
      },
      { latitude: 0, longitude: 0, accuracyMeters: 5 },
      { restrictedProfiles: async () => new Map() }
    );

    expect(captured).toBeNull();
    expect(statements).toHaveLength(1);
  });

  test("the employee's notice answers off", async () => {
    const { tx } = fakeTransaction();

    expect(await readNoticeStatus(tx, "tenant", "employment")).toMatchObject({
      enabled: false,
      notice: null,
      acknowledged: false
    });
  });

  test("no acknowledgment is recorded", async () => {
    const { tx, statements } = fakeTransaction();

    expect(
      await acknowledgeNotice(tx, "tenant", actor, "employment", NOTICE)
    ).toEqual({ outcome: "not_current" });
    expect(statements.join("\n")).not.toContain("INSERT");
  });

  test("only tests can change the flag", () => {
    const callers = ["src", "scripts"].flatMap((root) =>
      (readdirSync(root, { recursive: true }) as string[])
        .filter((file) => /\.(ts|tsx|mjs|js|astro)$/.test(file))
        .map((file) => join(root, file))
        .filter((file) =>
          readFileSync(file, "utf8").includes(
            "setGeolocationErasureLinkedForTesting"
          )
        )
    );

    expect(callers).toEqual([
      "src/modules/hr-workforce/domain/hr-geolocation-availability.ts"
    ]);
  });
});

describe("security:readiness on a switch that is stored as on while it is blocked", () => {
  beforeEach(() => {
    restore = setGeolocationErasureLinkedForTesting(false);
  });

  const check = (countTenants: () => Promise<number>) =>
    checkGeolocationSwitchedOn({ countTenants });

  test("none passes", async () => {
    expect(await check(async () => 0)).toMatchObject({
      status: "pass",
      severity: "warning"
    });
  });

  test("the number of tenants is reported, as a warning", async () => {
    const result = await check(async () => 3);

    expect(result).toMatchObject({ status: "fail", severity: "warning" });
    expect(result.evidence).toContain("3 tenant(s)");
  });

  test("a count that cannot be read is not checked, never zero", async () => {
    const result = await check(async () => {
      throw new Error("no connection");
    });

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("Not checked");
    expect(result.evidence).not.toContain("0 tenant");
  });
});
