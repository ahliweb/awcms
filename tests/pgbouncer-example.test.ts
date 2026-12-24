/**
 * The example in `deploy/pgbouncer` can start. PgBouncer opens a unix socket
 * next to its port and stops when it cannot, so a read-only root needs a
 * writable folder for it. The example had none from its first version (#1286)
 * and restarted forever; no test had ever started it.
 *
 * Pure: reads the two example files, no Docker.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const EXAMPLE = join(import.meta.dir, "..", "deploy", "pgbouncer");

test("PgBouncer can write its unix socket although the root is read-only", () => {
  const { services } = Bun.YAML.parse(
    readFileSync(join(EXAMPLE, "docker-compose.yml"), "utf8")
  ) as {
    services: { pgbouncer: { read_only: boolean; tmpfs?: string[] } };
  };
  const ini = readFileSync(join(EXAMPLE, "pgbouncer.ini.example"), "utf8");
  // PgBouncer's own default, unless the example names another folder.
  const folder = /^unix_socket_dir\s*=\s*(\S+)/m.exec(ini)?.[1] ?? "/tmp";

  expect(services.pgbouncer.read_only).toBe(true);
  expect(services.pgbouncer.tmpfs ?? []).toContain(folder);
});
