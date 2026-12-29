/**
 * edge-cache-vcl-smoke.ts — `bun run edge-cache:vcl:smoke`.
 *
 * Issue #2220. Runs `infra/varnish/default.vcl` in the image that
 * `infra/varnish/docker-compose.varnish.yml` pins, with the `varnishd` arguments
 * of that file, in front of a stand-in application. A VCL that no longer
 * compiles, or an image bump that changes what is cached or purged, fails here.
 * The other tests read the VCL as text and cannot see either.
 *
 * Needs Docker and `curl`, so CI runs it (job `varnish-vcl` in `ci.yml`) and
 * `bun run check` does not. It stands in for the application only: it does not
 * replace the acceptance test of a deployment
 * (`docs/awcms/environments.md` §Acceptance test).
 *
 * The container reaches the stand-in through `host-gateway` on port 4321, the
 * port the VCL names, so that port has to be free.
 */
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const varnishDir = resolve(root, "infra/varnish");
const container = `awcms-vcl-smoke-${crypto.randomUUID().slice(0, 8)}`;
const purgeToken = `${crypto.randomUUID()}${crypto.randomUUID()}`;

type Compose = { services: { varnish: { image: string; command: string } } };

async function run(command: string[]) {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ]);

  return { stdout, stderr, code };
}

async function docker(...args: string[]) {
  const result = await run(["docker", ...args]);

  if (result.code !== 0) {
    throw new Error(`docker ${args[0]} failed: ${result.stderr.trim()}`);
  }

  return result.stdout.trim();
}

/** The `Surrogate-Key` of each stand-in path that has its own. */
const surrogateKeys: Record<string, string> = {
  "/dotted": "t:a.b",
  "/dot-neighbor": "t:aXb",
  "/prefix": "t:abc",
  "/prefix-longer": "t:abcdef"
};

/** Stand-in application: tags every response except the two that say otherwise. */
function standIn(request: Request) {
  const { pathname } = new URL(request.url);
  const headers = new Headers({
    "Content-Type": "text/plain",
    "X-Edge-Cache-Skip": "smoke"
  });

  if (pathname !== "/untagged") {
    headers.set("Surrogate-Control", "max-age=300, stale-while-revalidate=30");
    headers.set("Surrogate-Key", surrogateKeys[pathname] ?? "t:page");
  }

  if (pathname === "/sets-cookie") {
    headers.set("Set-Cookie", "visitor=1");
  }

  return new Response(pathname, { headers });
}

let origin = "";

/** One request through Varnish, with `curl` because `fetch` cannot send `BAN`. */
async function request(
  path: string,
  headers: Record<string, string> = {},
  method = "GET"
) {
  const args = [
    "curl",
    "-sS",
    "--max-time",
    "10",
    "-D",
    "-",
    "-o",
    "/dev/null"
  ];

  if (method !== "GET") {
    args.push("-X", method);
  }

  for (const [name, value] of Object.entries(headers)) {
    args.push("-H", `${name}: ${value}`);
  }

  const result = await run([...args, `${origin}${path}`]);
  const [statusLine = "", ...lines] = result.stdout.split("\r\n");
  const responseHeaders = new Headers();

  for (const line of lines) {
    const colon = line.indexOf(":");

    if (colon > 0) {
      responseHeaders.append(
        line.slice(0, colon),
        line.slice(colon + 1).trim()
      );
    }
  }

  return {
    status: Number(statusLine.split(" ")[1] ?? 0),
    headers: responseHeaders
  };
}

const failures: string[] = [];

function expect(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) {
    console.log(`ok    ${name}`);
  } else {
    console.log(`FAIL  ${name}: expected ${expected}, got ${actual}`);
    failures.push(name);
  }
}

async function cacheState(path: string, headers?: Record<string, string>) {
  const response = await request(path, headers);

  return `${response.status} ${response.headers.get("X-Cache")}`;
}

/** First request fetches, second is served from the cache. */
async function expectCached(
  name: string,
  path: string,
  headers?: Record<string, string>
) {
  expect(`${name}: first`, await cacheState(path, headers), "200 MISS");
  expect(`${name}: second`, await cacheState(path, headers), "200 HIT");
}

async function expectNeverCached(
  name: string,
  path: string,
  headers?: Record<string, string>
) {
  expect(`${name}: first`, await cacheState(path, headers), "200 MISS");
  expect(`${name}: second`, await cacheState(path, headers), "200 MISS");
}

async function purge(
  key: string,
  { method = "POST", token = purgeToken } = {}
) {
  const path = method === "BAN" ? "/" : "/__edge-cache-purge";
  const response = await request(
    path,
    { "X-Edge-Purge-Token": token, "X-Edge-Purge-Key": key },
    method
  );

  return response.status;
}

async function checks() {
  const first = await request("/page");
  const second = await request("/page");

  expect("tagged page: first", first.headers.get("X-Cache"), "MISS");
  expect("tagged page: second", second.headers.get("X-Cache"), "HIT");

  for (const header of [
    "Surrogate-Control",
    "Surrogate-Key",
    "X-Edge-Cache-Skip"
  ]) {
    expect(`${header} stays inside`, second.headers.get(header), null);
  }

  await expectNeverCached("untagged response", "/untagged");
  await expectNeverCached("response with Set-Cookie", "/sets-cookie");
  await expectNeverCached("/admin", "/admin");
  await expectNeverCached("/api/", "/api/v1/health");
  await expectNeverCached("Authorization", "/page", {
    Authorization: "Bearer smoke"
  });
  await expectNeverCached("session cookie", "/page", {
    Cookie: "awcms_session=smoke"
  });
  expect(
    "locale and third-party cookies share the entry",
    await cacheState("/page", { Cookie: "awcms_locale=en; _ga=1" }),
    "200 HIT"
  );
  await expectCached("another host has its own entry", "/page", {
    Host: "other.example.test"
  });

  await expectCached("key with a dot", "/dotted");
  await expectCached("key that differs where the dot is", "/dot-neighbor");
  await expectCached("short key", "/prefix");
  await expectCached("longer key with the same start", "/prefix-longer");

  expect(
    "purge with a wrong token",
    await purge("t:page", { token: "wrong" }),
    403
  );
  expect("purge with an invalid key", await purge(".*"), 400);
  expect("refused purges leave the page", await cacheState("/page"), "200 HIT");

  expect("purge by POST", await purge("t:a.b"), 200);
  expect("purged page", await cacheState("/dotted"), "200 MISS");
  expect("a dot is literal", await cacheState("/dot-neighbor"), "200 HIT");

  expect("purge by BAN", await purge("t:abc", { method: "BAN" }), 200);
  expect("banned page", await cacheState("/prefix"), "200 MISS");
  expect(
    "a key matches whole tokens",
    await cacheState("/prefix-longer"),
    "200 HIT"
  );
  expect("unrelated page stays", await cacheState("/page"), "200 HIT");
}

async function waitUntilReady() {
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    const ping = await run(["docker", "exec", container, "varnishadm", "ping"]);

    // A 503 means the backend probe has not passed yet.
    if (ping.code === 0 && (await request("/api/ready")).status === 200) {
      return;
    }

    await Bun.sleep(1000);
  }

  throw new Error("Varnish did not become ready within 60 s");
}

async function main() {
  const compose = Bun.YAML.parse(
    await Bun.file(resolve(varnishDir, "docker-compose.varnish.yml")).text()
  ) as Compose;
  const { image, command } = compose.services.varnish;
  const server = Bun.serve({ hostname: "0.0.0.0", port: 4321, fetch: standIn });

  try {
    console.log(`image: ${image}`);
    await docker(
      "run",
      "--detach",
      "--name",
      container,
      "--add-host",
      "app:host-gateway",
      "--publish",
      "127.0.0.1::80",
      "--volume",
      `${varnishDir}/default.vcl:/etc/varnish/default.vcl:ro`,
      "--env",
      `EDGE_CACHE_PURGE_TOKEN=${purgeToken}`,
      image,
      ...command.trim().split(/\s+/)
    );
    origin = `http://${(await docker("port", container, "80/tcp")).split("\n")[0]}`;
    await waitUntilReady();
    await checks();
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
    console.log(`FAIL  ${failures.at(-1)}`);
  } finally {
    if (failures.length > 0) {
      const logs = await run(["docker", "logs", container]);
      console.log(logs.stdout + logs.stderr);
    }

    await run(["docker", "rm", "--force", container]);
    await server.stop(true);
  }

  if (failures.length > 0) {
    console.log(`edge-cache:vcl:smoke: ${failures.length} failed`);
    process.exit(1);
  }

  console.log("edge-cache:vcl:smoke: passed");
}

await main();
