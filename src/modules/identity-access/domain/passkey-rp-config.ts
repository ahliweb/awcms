/**
 * Passkey relying-party configuration (ADR-0168 S3 prerequisite, Issue #1608,
 * item 5). Pure: no I/O, and the environment is an ARGUMENT, so
 * `config:validate` (`scripts/validate-env.ts`) and the future S3 runtime read
 * the same function and cannot disagree.
 *
 * The RP ID is ALWAYS the exact host of the validated `APP_URL` (ADR-0168 §Answers
 * Q2: the parent domain widens the blast radius of a subdomain takeover, and
 * changing the value after enrolment invalidates every passkey). There is no
 * override. The allowed origins are the `APP_URL` origin plus the explicit
 * `AUTH_PASSKEY_EXTRA_ORIGINS`; each extra origin's host must equal the RP ID
 * or be a dot-boundary subdomain of it, so the browser accepts the RP ID there.
 *
 * Known limit, stated rather than hidden: a registrable-domain test needs the
 * Public Suffix List, which this repository does not vendor (a dependency or a
 * data file is an owner decision). {@link KNOWN_PUBLIC_SUFFIXES} is a SHORT
 * built-in list kept as defence in depth, NOT the full Public Suffix List; a
 * multi-label public suffix that is not in it is not detected. The real
 * defence is the exact-host rule above: an `APP_URL` host that is itself a
 * public suffix is an operator error no list can fully catch.
 */

/** A short, deliberately incomplete list, defence in depth only; see the module header. */
export const KNOWN_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // Indonesia (the primary market of this template).
  "ac.id",
  "biz.id",
  "co.id",
  "desa.id",
  "go.id",
  "mil.id",
  "my.id",
  "net.id",
  "or.id",
  "ponpes.id",
  "sch.id",
  "web.id",
  // Common country second-level suffixes.
  "ac.uk",
  "co.uk",
  "gov.uk",
  "org.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "co.nz",
  "co.in",
  "co.za",
  "com.br",
  "com.cn",
  "com.my",
  "com.sg",
  // Shared hosting / platform suffixes where each tenant owns a sub-label.
  "appspot.com",
  "azurewebsites.net",
  "blogspot.com",
  "cloudfront.net",
  "firebaseapp.com",
  "fly.dev",
  "github.io",
  "herokuapp.com",
  "netlify.app",
  "onrender.com",
  "pages.dev",
  "vercel.app",
  "web.app",
  "workers.dev"
]);

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Problems with the RP ID alone (shape), independent of any origin. */
function rpIdShapeProblem(rpId: string): string | null {
  if (rpId === "") return "RP ID kosong.";
  if (rpId.length > 253)
    return "RP ID lebih panjang dari 253 karakter (batas nama host).";
  if (IPV4.test(rpId) || rpId.includes(":") || rpId.includes("["))
    return "RP ID bukan nama host (alamat IP tidak diterima WebAuthn).";
  if (!rpId.split(".").every((label) => LABEL.test(label)))
    return "RP ID harus nama host huruf kecil tanpa skema, port, path, spasi, wildcard, atau titik di ujung.";
  return null;
}

/**
 * Every problem with `rpId` against `origins`, as Indonesian operator
 * messages (the language of `config:validate`). Empty list = valid. Names the
 * offending value only, never a secret (an origin and an RP ID are public).
 */
export function passkeyRpConfigProblems(input: {
  rpId: string;
  origins: readonly string[];
  /** `APP_ENV`; plain http for `localhost` is refused in `production`. */
  appEnv?: string;
}): string[] {
  const problems: string[] = [];
  const { rpId, origins } = input;
  const shape = rpIdShapeProblem(rpId);

  if (shape) problems.push(`Passkey: ${shape} (nilai: "${rpId}")`);
  if (origins.length === 0)
    problems.push("Passkey: daftar origin yang diizinkan kosong.");
  if (shape) return problems;

  if (KNOWN_PUBLIC_SUFFIXES.has(rpId))
    problems.push(
      `Passkey: RP ID "${rpId}" adalah public suffix; passkey akan berlaku bagi semua situs di bawahnya. Pakai host aplikasi persis.`
    );

  for (const origin of origins) {
    let url: URL;

    try {
      url = new URL(origin);
    } catch {
      problems.push(`Passkey: origin "${origin}" bukan URL yang sah.`);
      continue;
    }

    // The verifier compares clientDataJSON.origin as an EXACT string, so an
    // allow-list entry that is not already in serialised-origin form (a path,
    // a trailing slash, an upper-case host, an explicit default port) can
    // never match and would silently refuse every ceremony.
    const canonicalForm = url.origin;

    if (canonicalForm !== origin || canonicalForm === "null") {
      problems.push(
        `Passkey: origin "${origin}" harus berbentuk persis skema://host[:port] tanpa path, garis miring akhir, atau kredensial (bentuk yang dipakai browser: "${canonicalForm}").`
      );
      continue;
    }

    const localhostHttp =
      url.protocol === "http:" &&
      url.hostname === "localhost" &&
      input.appEnv?.trim().toLowerCase() !== "production";

    if (url.protocol !== "https:" && !localhostHttp) {
      problems.push(
        `Passkey: origin "${origin}" harus https (http hanya untuk localhost di luar produksi); WebAuthn butuh secure context.`
      );
      continue;
    }

    const host = url.hostname;
    const covered = host === rpId || host.endsWith(`.${rpId}`);

    if (!covered) {
      problems.push(
        `Passkey: RP ID "${rpId}" bukan host atau akhiran-domain dari origin "${origin}"; browser akan menolak setiap upacara di origin itu.`
      );
    } else if (!rpId.includes(".") && host !== rpId) {
      // Single label that is not the host itself is a TLD ("com", "id").
      problems.push(
        `Passkey: RP ID "${rpId}" satu label dan bukan host origin "${origin}"; itu public suffix (TLD).`
      );
    }
  }

  return problems;
}

/**
 * True when `rpId` has the exact shape the verifier compares against: a
 * non-empty, lower-case ASCII host name (labels of letters, digits, hyphens),
 * not an IP address, with no scheme, port, path or trailing dot.
 */
export function isWellFormedRpId(rpId: unknown): rpId is string {
  return typeof rpId === "string" && rpIdShapeProblem(rpId) === null;
}

/** The result of {@link resolvePasskeyRpConfig}. */
export type PasskeyRpConfig =
  | { ok: true; rpId: string; origins: readonly string[] }
  | { ok: false; problems: string[] };

/**
 * Derives the passkey relying-party configuration from the environment: the
 * RP ID is the exact host of `APP_URL`; the origins are the `APP_URL` origin
 * plus the comma-separated `AUTH_PASSKEY_EXTRA_ORIGINS`. Independent of
 * `AUTH_PASSKEY_ENABLED` (the caller decides whether passkeys are on).
 *
 * Both `config:validate` and S3 call this, so the value the validator checked
 * is the value the server uses. `AUTH_PASSKEY_RP_ID` is NOT read as a value; a
 * non-empty one is reported as a problem so it can never be silently ignored.
 */
export function resolvePasskeyRpConfig(
  env: Readonly<Record<string, string | undefined>>
): PasskeyRpConfig {
  let appOrigin: string;
  let appHost: string;

  try {
    const url = new URL((env.APP_URL ?? "").trim());

    appOrigin = url.origin;
    appHost = url.hostname;
  } catch {
    return {
      ok: false,
      problems: [
        "Passkey: APP_URL yang sah wajib ada (origin dan RP ID passkey diturunkan darinya)."
      ]
    };
  }

  const problems: string[] = [];

  if ((env["AUTH_PASSKEY_RP_ID"] ?? "").trim() !== "") {
    problems.push(
      "Passkey: AUTH_PASSKEY_RP_ID tidak didukung; RP ID selalu host APP_URL persis (ADR-0168 Q2). Hapus variabel itu."
    );
  }

  const extras = (env.AUTH_PASSKEY_EXTRA_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");
  const origins = [appOrigin, ...extras];

  problems.push(
    ...passkeyRpConfigProblems({
      rpId: appHost,
      origins,
      appEnv: env.APP_ENV
    })
  );

  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, rpId: appHost, origins };
}
