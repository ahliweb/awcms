/**
 * `erasures:replay` compares two connections by the start of their server
 * (Issue #2404). The comparison must not depend on the time zone of a session.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  adminUrlForDatabase,
  EPHEMERAL_DATABASE_NAME,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { serverStartEpoch } from "../../src/lib/retention/erasure-replay";

const suite = integrationEnabled ? describe : describe.skip;

suite("serverStartEpoch", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test("two sessions in different time zones compare equal", async () => {
    const url = adminUrlForDatabase(EPHEMERAL_DATABASE_NAME);
    const zones = ["UTC", "Asia/Jakarta"];
    const connections = zones.map(() => new Bun.SQL(url, { max: 1 }));

    try {
      const seen = [];

      for (const [index, sql] of connections.entries()) {
        await sql.unsafe(`SET TimeZone = '${zones[index]}'`);
        const [text] = (await sql`
          SELECT pg_postmaster_start_time()::text AS started
        `) as { started: string }[];
        seen.push({
          text: text!.started,
          epoch: await serverStartEpoch(sql)
        });
      }

      // The text differs, which is why it is not what is compared.
      expect(seen[0]!.text).not.toBe(seen[1]!.text);
      expect(seen[0]!.epoch).toBe(seen[1]!.epoch);
    } finally {
      await Promise.all(connections.map((sql) => sql.close()));
    }
  });
});
