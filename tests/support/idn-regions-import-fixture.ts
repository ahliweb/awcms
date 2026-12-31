/** A small vendored-dump tree, and the real `idn-regions:import` command run on it. */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { IDN_ADMIN_REGIONS_DUMP_PATH } from "../../src/modules/idn-admin-regions/domain/source-provenance";

const DATA_DIRECTORY = "data/idn-admin-regions";
const SCRIPT = path.resolve(
  import.meta.dir,
  "../../scripts/idn-regions-import.ts"
);

export async function writeImportFixture(
  rootDir: string,
  options: { manifestSha256?: string; villageCode?: string } = {}
): Promise<void> {
  const dump = [
    "('11','Aceh'),",
    "('11.01','Kabupaten Aceh Selatan'),",
    "('11.01.01','Bakongan'),",
    `('${options.villageCode ?? "11.01.01.2001"}','Keude Bakongan');`
  ].join("\n");
  const dumpPath = path.join(rootDir, IDN_ADMIN_REGIONS_DUMP_PATH);

  await mkdir(path.dirname(dumpPath), { recursive: true });
  await writeFile(dumpPath, dump);
  await writeFile(
    path.join(rootDir, DATA_DIRECTORY, "manifest.json"),
    JSON.stringify({
      upstream: { commit: "test0000000000000000000000000000000000" },
      files: [
        {
          path: path.posix.relative(
            DATA_DIRECTORY,
            IDN_ADMIN_REGIONS_DUMP_PATH
          ),
          sha256:
            options.manifestSha256 ??
            createHash("sha256").update(dump).digest("hex"),
          decreeReference: "Test Decree"
        }
      ]
    })
  );
}

export function runImportCommand(
  rootDir: string,
  args: string[],
  env: Record<string, string>
): { exitCode: number; output: string } {
  const result = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    cwd: rootDir,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe"
  });

  return {
    exitCode: result.exitCode ?? -1,
    output: `${result.stdout}\n${result.stderr}`
  };
}
