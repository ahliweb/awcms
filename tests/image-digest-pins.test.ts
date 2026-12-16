/**
 * Every container image reference is pinned by digest (Issue #2001, F-SEC-08).
 *
 * A tag can be moved in the registry, so `postgres:18.7` today and tomorrow are
 * not guaranteed to be the same bytes, and the `jobs` image (which receives job
 * secrets) is built from one of them. The reference form is
 * `name:tag@sha256:<64 hex>`: the tag stays for readability and for
 * `deps:freshness`, the digest (of the multi-arch INDEX, so amd64 and arm64
 * both keep working) is what the container runtime actually resolves.
 *
 * Pure: reads the repository files only, no registry and no Docker.
 *
 * Scope: every tracked `Dockerfile*` (`FROM`), every tracked `*.yml`/`*.yaml`
 * (`image:` and `<NAME>_IMAGE:`), every `*.crontab` (`docker run` image
 * arguments), plus the operator commands in `deploy/**\/*.sh` and the docs that
 * tell an operator what to run. A reference that cannot be pinned must be listed
 * in EXCEPTIONS below with a reason; there is none for a literal reference.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { extractCiPostgresVersions } from "../scripts/family-conformance-check";

const ROOT = path.resolve(import.meta.dir, "..");

export type Finding = { file: string; line: number; ref: string };

const DIGEST = /@sha256:[0-9a-f]{64}$/;
// `image:tag` with an explicit version-like tag (a registry host with a port is
// `host:5000/name`, which has a `/` after the colon and does not match).
const IMAGE_TOKEN =
  /^(?:[a-z0-9][a-z0-9.-]*\/)*[a-z0-9][a-z0-9._-]*:[0-9][A-Za-z0-9._-]*(?:@\S+)?$/;
const KEYED =
  /^\s*(?:-\s*)?(?:image|[A-Z][A-Z0-9_]*_IMAGE):\s*["']?([^\s"'#]+)["']?\s*(?:#.*)?$/;
// A reference that STARTS a command line (after indentation and an optional
// `#` in a script header), which is how an operator command lists its image:
// `  postgres:18.7@sha256:... bash /scripts/...`. Prose that mentions a version
// mid-sentence, or a `host:port` such as `varnish:80`, does not start a line.
const COMMAND_IMAGE =
  /^\s*(?:#\s*)?((?:oven\/bun|postgres|redis|alpine|varnish|edoburu\/pgbouncer):[0-9][A-Za-z0-9._-]*)(@sha256:[0-9a-f]{64})?\s*(?:\\|bash\b|bun\b|redis-server\b|$)/;

/**
 * Values the scan sees but cannot pin: file, exact value, and why that is fine.
 * Adding to this list needs a reason a reviewer can check.
 */
export const EXCEPTIONS: readonly {
  file: string;
  value: string;
  reason: string;
}[] = [
  {
    file: ".github/workflows/release.yml",
    value: "${{ steps.tags.outputs.primary }}@${{ steps.push.outputs.digest }}",
    reason:
      "provenance attestation subject: it is the application image this job has just pushed, named by the digest the push step returned, so it is digest-addressed by construction"
  }
];

export function scanDockerfile(file: string, text: string): Finding[] {
  const stages = new Set<string>();
  const out: Finding[] = [];

  text.split(/\r?\n/).forEach((raw, index) => {
    const match = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(
      raw.trim()
    );

    if (!match?.[1]) {
      return;
    }

    const source = match[1];
    const isStage = stages.has(source.toLowerCase());

    if (match[2]) {
      stages.add(match[2].toLowerCase());
    }

    if (!isStage && source !== "scratch" && !DIGEST.test(source)) {
      out.push({ file, line: index + 1, ref: source });
    }
  });

  return out;
}

export function scanKeyed(file: string, text: string): Finding[] {
  const out: Finding[] = [];

  text.split(/\r?\n/).forEach((raw, index) => {
    const value = KEYED.exec(raw)?.[1];

    if (!value || DIGEST.test(value)) {
      return;
    }

    const excepted = EXCEPTIONS.some(
      (e) => e.file === file && e.value === value
    );

    if (!excepted && (IMAGE_TOKEN.test(value) || value.includes("$"))) {
      out.push({ file, line: index + 1, ref: value });
    }
  });

  return out;
}

export function scanDockerRun(file: string, text: string): Finding[] {
  const out: Finding[] = [];

  text.split(/\r?\n/).forEach((raw, index) => {
    if (raw.trimStart().startsWith("#") || !raw.includes("docker run")) {
      return;
    }

    for (const token of raw.split(/\s+/)) {
      if (IMAGE_TOKEN.test(token) && !DIGEST.test(token)) {
        out.push({ file, line: index + 1, ref: token });
      }
    }
  });

  return out;
}

/** Known-repository references in prose/commands: operator docs and script headers. */
export function scanKnownRepositories(file: string, text: string): Finding[] {
  const out: Finding[] = [];

  text.split(/\r?\n/).forEach((raw, index) => {
    const match = COMMAND_IMAGE.exec(raw);

    if (match?.[1] && !match[2]) {
      out.push({ file, line: index + 1, ref: match[1] });
    }
  });

  return out;
}

function tracked(): string[] {
  const proc = Bun.spawnSync(["git", "ls-files"], { cwd: ROOT });

  return new TextDecoder().decode(proc.stdout).split("\n").filter(Boolean);
}

function read(file: string): string {
  return readFileSync(path.join(ROOT, file), "utf8");
}

function format(findings: Finding[]): string[] {
  return findings.map((f) => `${f.file}:${f.line} ${f.ref}`);
}

describe("every container image reference carries a digest (Issue #2001)", () => {
  const files = tracked();
  const dockerfiles = files.filter((f) =>
    /(^|\/)Dockerfile(\.[\w.-]+)?$/.test(f)
  );
  const yaml = files.filter((f) => /\.ya?ml$/.test(f));
  const crontabs = files.filter((f) => f.endsWith(".crontab"));
  // Operator commands: script headers under deploy/ and the docs that tell an
  // operator what to run. Archived research and the changelog describe the past.
  const operator = files.filter(
    (f) =>
      (/^deploy\/.*\.sh$/.test(f) ||
        /^docs\/awcms\/(deploy-coolify|environments)(\.id)?\.md$/.test(f)) &&
      !f.includes("CHANGELOG")
  );

  test("the scan sees the files that name images (it has not gone blind)", () => {
    expect(dockerfiles).toContain("Dockerfile.production");
    expect(yaml).toContain(".github/workflows/ci.yml");
    expect(yaml).toContain("deploy/redis/docker-compose.yml");
    expect(crontabs).toContain("deploy/cron/awcms.crontab");
    expect(operator.length).toBeGreaterThan(2);
    // ... and it finds the references in them, pinned.
    expect(read("deploy/redis/docker-compose.yml")).toMatch(/image: redis:/);
  });

  test("Dockerfile FROM lines", () => {
    expect(
      format(dockerfiles.flatMap((f) => scanDockerfile(f, read(f))))
    ).toEqual([]);
  });

  test("YAML `image:` and `*_IMAGE:` values (compose, workflow services, CI env)", () => {
    expect(format(yaml.flatMap((f) => scanKeyed(f, read(f))))).toEqual([]);
  });

  test("crontab `docker run` image arguments", () => {
    expect(format(crontabs.flatMap((f) => scanDockerRun(f, read(f))))).toEqual(
      []
    );
  });

  test("operator commands in deploy scripts and deploy/environment docs", () => {
    expect(
      format(operator.flatMap((f) => scanKnownRepositories(f, read(f))))
    ).toEqual([]);
  });

  test("every exception is still needed, and says why", () => {
    for (const e of EXCEPTIONS) {
      expect(e.reason.length).toBeGreaterThan(30);
      expect(read(e.file)).toContain(e.value);
    }
  });

  test("the gate fails on an unpinned reference (negative fixtures)", () => {
    const sha = `@sha256:${"a".repeat(64)}`;

    expect(
      scanDockerfile(
        "Dockerfile.fx",
        `FROM oven/bun:1.4.5 AS base\nFROM base AS deps\nFROM scratch\nFROM oven/bun:1.4.5${sha} AS ok`
      ).map((f) => f.ref)
    ).toEqual(["oven/bun:1.4.5"]);
    expect(
      scanKeyed(
        "fx.yml",
        [
          "    image: postgres:18.7",
          `    image: postgres:18.7${sha}`,
          "          REDIS_IMAGE: redis:8.2.7-alpine",
          "    image: ${REGISTRY}/app:1",
          "    image: postgres:18.7@sha256:abc"
        ].join("\n")
      ).map((f) => f.ref)
    ).toEqual([
      "postgres:18.7",
      "redis:8.2.7-alpine",
      "${REGISTRY}/app:1",
      "postgres:18.7@sha256:abc"
    ]);
    expect(
      scanDockerRun(
        "fx.crontab",
        [
          "# docker run --rm postgres:18.7 is a comment",
          `A=docker run --rm -v /a:/b oven/bun:1.4.5-alpine${sha} bun run`,
          "B=docker run --rm -v /a:/b postgres:18.7 bash"
        ].join("\n")
      ).map((f) => f.ref)
    ).toEqual(["postgres:18.7"]);
    expect(
      scanKnownRepositories(
        "fx.md",
        `  postgres:18.7 bash\n  postgres:18.7${sha} bash\nthe default is postgres:18.7 here\nhttp://varnish:80`
      ).map((f) => f.ref)
    ).toEqual(["postgres:18.7"]);
  });

  test("the family conformance gate still reads the PostgreSQL version from a digest-pinned CI service", () => {
    expect(
      extractCiPostgresVersions(
        `image: postgres:18.7@sha256:${"a".repeat(64)}\nimage: postgres:18.7`
      )
    ).toEqual(["18.7"]);
  });
});
