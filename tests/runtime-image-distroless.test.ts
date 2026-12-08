/**
 * The application image is distroless and shell-less, and the job runner does not
 * `exec` into it — Issue #1785 (owner decision of 2026-12-07).
 *
 * ## What is enforced
 *
 * 1. The `runtime` stage of `Dockerfile.production` starts `FROM
 *    oven/bun:<packageManager pin>-distroless@sha256:<64 hex>` — the pinned
 *    version, the distroless variant, and a digest (a tag alone floats).
 * 2. That stage has NO `RUN` and no shell in any launch path: `CMD`,
 *    `ENTRYPOINT` and `HEALTHCHECK CMD` are exec-form arrays whose first word is
 *    `bun`. A shell-form instruction compiles into `/bin/sh -c ...`, which the
 *    image does not have, so it builds green and fails at container start.
 * 3. `ENTRYPOINT []` clears the base's `ENTRYPOINT ["/usr/local/bin/bun"]`;
 *    without it `CMD ["bun", ...]` runs `bun bun ./dist/...`.
 * 4. The process is non-root by NUMERIC id (`USER 1000:1000`): the base has no
 *    `bun` user, so `USER bun` would fail at start, and so would `--chown=bun:bun`
 *    at build.
 * 5. `ops/run-job.sh` reads the app container's environment with `docker
 *    inspect --format`, never `docker exec` / `printenv`, and no `docker inspect`
 *    without `--format` (the unfiltered document holds every secret).
 *
 * ## What this cannot prove
 *
 * That the built image starts, passes its HEALTHCHECK, or serves traffic: nothing
 * here builds an image. That is the deploy rehearsal the owner made mandatory
 * before the first production deploy (docs/awcms/deploy-coolify.md §"Deploy
 * rehearsal"). These are the static properties that make a green build
 * and a dead container impossible to confuse.
 *
 * Every rule is a pure function over text so the tests below can prove each one
 * turns red when the Dockerfile is broken in exactly that way.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  execWords,
  parseDockerfile,
  pinnedBunVersion
} from "./support/bun-only-launch-scan";

const read = (file: string) => readFileSync(file, "utf8");
const PIN = pinnedBunVersion(
  (JSON.parse(read("package.json")) as { packageManager?: string })
    .packageManager
);

const SHELLS = ["sh", "bash", "ash", "dash", "zsh", "curl", "wget", "printenv"];

/** Instructions a shell-less runtime stage may contain. `RUN` is deliberately absent. */
const ALLOWED_KEYWORDS = new Set([
  "FROM",
  "ARG",
  "ENV",
  "LABEL",
  "WORKDIR",
  "COPY",
  "USER",
  "EXPOSE",
  "HEALTHCHECK",
  "ENTRYPOINT",
  "CMD"
]);

/** Every way the `runtime` stage of `dockerfile` is not a sound distroless stage. */
function distrolessRuntimeProblems(dockerfile: string, pin: string): string[] {
  const problems: string[] = [];
  const stage = parseDockerfile(dockerfile).filter(
    (i) => i.stage === "runtime"
  );
  const from = stage.find((i) => i.keyword === "FROM");

  if (!from) return ["there is no `runtime` stage"];

  const ref = from.args.split(/\s+/)[0] ?? "";
  const expected = new RegExp(
    `^oven/bun:${pin.replaceAll(".", "\\.")}-distroless@sha256:[0-9a-f]{64}$`
  );
  if (!expected.test(ref)) {
    problems.push(
      `FROM ${ref}: must be oven/bun:${pin}-distroless@sha256:<64 lower-case hex>`
    );
  }

  for (const ins of stage) {
    if (!ALLOWED_KEYWORDS.has(ins.keyword)) {
      problems.push(
        `${ins.keyword} (line ${ins.line}): the runtime stage has no shell to run it`
      );
    }
    if (ins.keyword === "COPY" && /--chown=\D/.test(ins.args)) {
      problems.push(
        `COPY (line ${ins.line}) chowns to a user NAME; the base has no named user, use 1000:1000`
      );
    }
  }

  // Launch paths must be exec-form arrays.
  const cmd = stage.filter((i) => i.keyword === "CMD");
  if (cmd.length !== 1 || !cmd[0]?.args.trim().startsWith("[")) {
    problems.push("CMD must be one exec-form array");
  } else if (execWords(cmd[0].args)[0] !== "bun") {
    problems.push("CMD must start with `bun`");
  }

  const entrypoint = stage.filter((i) => i.keyword === "ENTRYPOINT");
  if (entrypoint.length !== 1 || entrypoint[0]?.args.trim() !== "[]") {
    problems.push(
      "ENTRYPOINT [] is required (the base's entrypoint is /usr/local/bin/bun)"
    );
  }

  const health = stage.filter((i) => i.keyword === "HEALTHCHECK");
  if (health.length !== 1) {
    problems.push("the runtime stage must keep exactly one HEALTHCHECK");
  } else {
    const after = /\bCMD\s+(.*)$/s.exec(health[0]?.args ?? "")?.[1] ?? "";
    if (!after.trim().startsWith("[")) {
      problems.push("HEALTHCHECK CMD must be an exec-form array");
    } else if (execWords(after)[0] !== "bun") {
      problems.push("HEALTHCHECK CMD must start with `bun`");
    }
  }

  for (const ins of stage) {
    if (!["CMD", "ENTRYPOINT", "HEALTHCHECK"].includes(ins.keyword)) continue;
    const words = execWords(
      ins.keyword === "HEALTHCHECK"
        ? (/\bCMD\s+(.*)$/s.exec(ins.args)?.[1] ?? "")
        : ins.args
    );
    // The first word is the program; a `-c`-style script argument may legally
    // contain anything, so only the program name is compared.
    const program = (words[0] ?? "").split("/").pop() ?? "";
    if (SHELLS.includes(program)) {
      problems.push(
        `${ins.keyword} starts \`${program}\`, which is not in the image`
      );
    }
  }

  // The process must not run as root, and not by a name the base does not have.
  const users = stage.filter((i) => i.keyword === "USER");
  const last = users.at(-1)?.args.trim() ?? "";
  if (!/^[1-9][0-9]*(:[1-9][0-9]*)?$/.test(last)) {
    problems.push(
      `the last USER is "${last}": it must be a numeric non-root id such as 1000:1000`
    );
  }

  return problems;
}

describe("Dockerfile.production `runtime` stage is a sound distroless stage", () => {
  const dockerfile = read("Dockerfile.production");

  test("the real file has no problem", () => {
    expect(distrolessRuntimeProblems(dockerfile, PIN)).toEqual([]);
  });

  test("it is the LAST stage, so a bare `docker build` still produces the app", () => {
    const froms = parseDockerfile(dockerfile).filter(
      (i) => i.keyword === "FROM"
    );
    expect(froms.at(-1)?.stage).toBe("runtime");
  });

  test("the `jobs` stage keeps the full base (run-job.sh runs sha256sum and bun run in it)", () => {
    const jobsFrom = parseDockerfile(dockerfile).find(
      (i) => i.stage === "jobs" && i.keyword === "FROM"
    );
    expect(jobsFrom?.args.split(/\s+/)[0]).toBe("base");
  });

  test("the digest pinned in the Dockerfile is a full index digest, not a prefix recorded in prose", () => {
    const from = parseDockerfile(dockerfile).find(
      (i) => i.stage === "runtime" && i.keyword === "FROM"
    );
    expect(from?.args).toMatch(/@sha256:[0-9a-f]{64}\s+AS\s+runtime$/i);
  });
});

describe("every way to break the runtime stage turns the rule red (mutation proof)", () => {
  const good = read("Dockerfile.production");
  const real = (from: string, to: string) => {
    expect(good).toContain(from);
    return good.replace(from, to);
  };
  const runtimeFrom = parseDockerfile(good).find(
    (i) => i.stage === "runtime" && i.keyword === "FROM"
  )!.args;
  const healthcheckTail = 'CMD ["bun", "-e",';
  const cases: Array<[string, string, RegExp]> = [
    [
      "a tag with no digest",
      real(runtimeFrom, `oven/bun:${PIN}-distroless AS runtime`),
      /FROM .*distroless@sha256/
    ],
    [
      "the Debian image again",
      real(runtimeFrom, `oven/bun:${PIN} AS runtime`),
      /FROM /
    ],
    [
      "another version's distroless",
      real(runtimeFrom, runtimeFrom.replace(PIN, "0.0.1")),
      /FROM /
    ],
    [
      "a short digest",
      real(runtimeFrom, runtimeFrom.replace(/[0-9a-f]{64}/, "abcdef012345")),
      /FROM /
    ],
    [
      "a RUN in the stage",
      real("ENV PORT=4321\n", "ENV PORT=4321\nRUN chmod 755 /home/bun\n"),
      /RUN .*no shell/
    ],
    [
      "a shell-form CMD",
      real(
        'CMD ["bun", "./dist/standalone-entry.mjs"]',
        "CMD bun ./dist/standalone-entry.mjs"
      ),
      /CMD must be one exec-form/
    ],
    [
      "a CMD through sh -c",
      real(
        'CMD ["bun", "./dist/standalone-entry.mjs"]',
        'CMD ["sh", "-c", "bun ./dist/standalone-entry.mjs"]'
      ),
      /CMD must start with `bun`/
    ],
    [
      "a missing ENTRYPOINT []",
      real("ENTRYPOINT []\n", ""),
      /ENTRYPOINT \[\] is required/
    ],
    [
      "a shell-form HEALTHCHECK",
      real(healthcheckTail, 'CMD bun -e "process.exit(0)" ['),
      /HEALTHCHECK CMD must be an exec-form/
    ],
    [
      "a curl HEALTHCHECK",
      real(healthcheckTail, 'CMD ["curl", "-f", "http://localhost/",'),
      /HEALTHCHECK CMD must start with `bun`/
    ],
    [
      "USER by a name the base does not have",
      real("USER 1000:1000\nEXPOSE", "USER bun\nEXPOSE"),
      /last USER/
    ],
    [
      "running as root",
      real("USER 1000:1000\nEXPOSE", "USER 0\nEXPOSE"),
      /last USER/
    ],
    [
      "no USER at all (root)",
      real("USER 1000:1000\nEXPOSE", "EXPOSE"),
      /last USER/
    ],
    [
      "a COPY chowning to a user name",
      real(
        "COPY --chown=1000:1000 package.json ./",
        "COPY --chown=bun:bun package.json ./"
      ),
      /chowns to a user NAME/
    ]
  ];

  for (const [name, mutated, expected] of cases) {
    test(name, () => {
      const problems = distrolessRuntimeProblems(mutated, PIN);
      expect(problems.length).toBeGreaterThan(0);
      expect(problems.some((p) => expected.test(p))).toBe(true);
    });
  }
});

describe("ops/run-job.sh reads the app environment without exec (Issue #1785)", () => {
  const code = read("ops/run-job.sh")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"));

  test("no `docker exec` and no `printenv` outside comments", () => {
    expect(code.filter((l) => /docker\s+exec\b/.test(l))).toEqual([]);
    expect(code.filter((l) => /\bprintenv\b/.test(l))).toEqual([]);
  });

  test("the environment comes from `docker inspect --format ... .Config.Env`", () => {
    expect(
      code.filter(
        (l) =>
          /docker\s+inspect\b/.test(l) &&
          l.includes("--format") &&
          l.includes(".Config.Env")
      )
    ).toHaveLength(1);
  });

  test("every `docker inspect` carries --format, so the full document (all secrets) is never printed", () => {
    const inspects = code.filter((l) =>
      /docker\s+(image\s+)?inspect\b/.test(l)
    );
    expect(inspects.length).toBeGreaterThan(0);
    for (const line of inspects) {
      // `docker image inspect <tag> >/dev/null` only tests existence.
      expect(line.includes("--format") || line.includes(">/dev/null")).toBe(
        true
      );
    }
  });

  test("the runner never traces itself (set -x would print the env it copies)", () => {
    expect(code.filter((l) => /\bset\s+-[a-z]*x/.test(l))).toEqual([]);
  });
});
