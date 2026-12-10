/**
 * Passkey relying-party configuration check (ADR-0168 S3 prerequisite, Issue
 * #1608, item 5). Pure: no I/O, no environment read, so `config:validate`
 * (`scripts/validate-env.ts`) and the future S3 runtime share one rule.
 *
 * WebAuthn lets a page use an RP ID only when that RP ID is a registrable
 * domain suffix of the page's origin host (§5.1.3 / §5.1.4.1). A configured RP
 * ID that is NOT such a suffix of an allowed origin makes every ceremony on
 * that origin fail in the browser with a `SecurityError`, and one that is a
 * PUBLIC suffix would let every site under it share credentials. Both are
 * deployment mistakes that should fail `config:validate`, not the first user.
 *
 * Known limit, stated rather than hidden: the registrable-domain test needs
 * the Public Suffix List, which this repository does not vendor (a dependency
 * or a data file is an owner decision). What is enforced WITHOUT it: the RP ID
 * is a well-formed lowercase host name (not an IP, no scheme/port/path), it
 * equals the origin host or is a dot-boundary suffix of it, a single-label RP
 * ID is only accepted when it IS the origin host (`localhost`), and an RP ID
 * that equals one of the entries of {@link KNOWN_PUBLIC_SUFFIXES} is refused.
 * A multi-label public suffix that is not in that short list is NOT detected;
 * the ADR's recommendation (the exact `APP_URL` host as RP ID, answer to Q2)
 * is the deployment-level defence.
 */

/** A short, deliberately incomplete list; see the module header. */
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
