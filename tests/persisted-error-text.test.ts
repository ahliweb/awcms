/**
 * Issue #1974 — error text that is stored or printed must not carry personal
 * data (email, phone, NIK, NPWP, IP) or the server's filesystem layout.
 * Synthetic corpus only.
 */
import { describe, expect, test } from "bun:test";

import {
  PERSISTED_ERROR_TEXT_MAX_LENGTH,
  redactSecretsInText,
  toPersistedErrorText
} from "../src/modules/_shared/redaction";
import { sanitizeErrorForLog } from "../src/lib/logging/error-sanitizer";

describe("redactSecretsInText covers personal data in free text (Issue #1974)", () => {
  test.each([
    ["Failed for user a.b+c@example.co.id on retry", "a.b+c@example.co.id"],
    ["notify 081234567890 failed", "081234567890"],
    ["notify +62 812-3456-7890 failed", "812-3456-7890"],
    ["notify 6281234567890 failed", "6281234567890"],
    ["call 021-555-1234 failed", "021-555-1234"],
    ["NIK 3201234567890001 rejected", "3201234567890001"],
    ["NPWP 01.234.567.8-901.000 rejected", "01.234.567.8-901.000"],
    ["NPWP 012345678901000 rejected", "012345678901000"],
    ["client 203.0.113.42 blocked", "203.0.113.42"],
    ["client 2001:0db8:0000:0000:0000:ff00:0042:8329 blocked", "ff00:0042"]
  ])("%s", (text, sensitive) => {
    const output = redactSecretsInText(text);

    expect(output).not.toContain(sensitive);
    expect(output).toContain("[REDACTED_");
  });

  test("ordinary technical text is left readable", () => {
    for (const text of [
      "connection refused to db:5432",
      "relation awcms_users does not exist (SQLSTATE 42P01)",
      "took 1234567 ms for 42 rows",
      "version 1.2.3 of build 45",
      "request 2d8b6e5a-1111-4222-8333-444455556666 timed out",
      "sha256 0123456789012345abcdef0123456789012345abcdef"
    ]) {
      expect(redactSecretsInText(text)).toBe(text);
    }
  });

  test("a connection string keeps its own replacement", () => {
    expect(redactSecretsInText("connect postgres://user:pw@db:5432/x")).toBe(
      "connect postgres://[REDACTED]@db:5432/x"
    );
  });

  test("sanitizeErrorForLog applies it to the message, the stack and the cause", () => {
    const error = new Error("Failed for user a@b.id", {
      cause: new Error("nik 3201234567890001")
    });
    const safe = sanitizeErrorForLog(error);

    expect(JSON.stringify(safe)).not.toContain("a@b.id");
    expect(JSON.stringify(safe)).not.toContain("3201234567890001");
  });
});

describe("toPersistedErrorText (Issue #1974)", () => {
  test("redacts personal data and secrets", () => {
    const text = toPersistedErrorText(
      new Error("export failed for a@b.id nik 3201234567890001 token=abc123")
    );

    expect(text).not.toContain("a@b.id");
    expect(text).not.toContain("3201234567890001");
    expect(text).not.toContain("abc123");
  });

  test("replaces absolute filesystem paths, POSIX and Windows", () => {
    expect(
      toPersistedErrorText(
        new Error(
          "ENOENT: no such file or directory, open '/var/awcms/exports/t1/report.csv'"
        )
      )
    ).toBe("ENOENT: no such file or directory, open '<path>'");
    expect(
      toPersistedErrorText(new Error("EACCES at C:\\data\\exports\\r.csv here"))
    ).toBe("EACCES at <path> here");
    expect(toPersistedErrorText(new Error("failed at /app/src/x.ts:12"))).toBe(
      "failed at <path>"
    );
  });

  test("leaves the path of a URL and ordinary slashes alone", () => {
    expect(
      toPersistedErrorText(new Error("GET https://host.example/a/b failed"))
    ).toBe("GET https://host.example/a/b failed");
    expect(toPersistedErrorText(new Error("ratio 1/2 and a/b"))).toBe(
      "ratio 1/2 and a/b"
    );
  });

  test("accepts a non-Error value and bounds the length", () => {
    expect(toPersistedErrorText("plain failure")).toBe("plain failure");

    const long = toPersistedErrorText(new Error("x".repeat(5000)));

    expect(long.length).toBeLessThanOrEqual(
      PERSISTED_ERROR_TEXT_MAX_LENGTH + 3
    );
  });
});

describe("a failed report export persists a redacted, path-free message (Issue #1974)", () => {
  test("generateProjectionExport stores no filesystem path and no personal data", async () => {
    const { generateProjectionExport } =
      await import("../src/modules/reporting/application/export-generation");
    const stored: unknown[][] = [];
    const run = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join(" ? ");

      if (text.includes("INSERT INTO awcms_reporting_export_runs")) {
        stored.push(values);

        return Promise.resolve([
          {
            id: "1",
            projection_key: "k",
            format: "csv",
            status: "failed",
            row_count: 0,
            error_message: values[8],
            created_at: new Date(),
            completed_at: new Date()
          }
        ]);
      }

      return Promise.resolve([]);
    };

    run.unsafe = () => Promise.resolve([]);
    run.begin = (callback: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
      callback(run as unknown as Bun.TransactionSQL);

    // A root path under a regular file makes the write fail with an ENOTDIR
    // error whose message carries the absolute path.
    const row = await generateProjectionExport(
      run as unknown as Bun.SQL,
      {
        tenantId: "11111111-1111-1111-1111-111111111111",
        format: "csv",
        scheduledExportId: null,
        requestedBy: null,
        correlationId: null,
        descriptor: {
          key: "k",
          ownerModuleKey: "reporting",
          metricLabels: { a: "A" },
          source: { strategy: "rebuild_only" },
          rebuildSource: { streams: [] }
        }
      } as never,
      {
        REPORTING_EXPORT_ROOT_PATH: `${import.meta.path}/sub/a@b.id`
      } as unknown as NodeJS.ProcessEnv
    );

    expect(row.status).toBe("failed");
    expect(row.errorMessage).toBeTruthy();
    expect(row.errorMessage).not.toContain(import.meta.dir);
    expect(row.errorMessage).not.toContain("a@b.id");
    expect(stored).toHaveLength(1);
  });
});
