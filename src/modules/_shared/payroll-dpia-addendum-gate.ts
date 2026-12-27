/**
 * The payroll DPIA-addendum go-live gate (Issue #1449; DPIA residuals R-11 and
 * R-13 of `docs/awcms/dpia-hr-payroll-phase-3.md`).
 *
 * ## The problem
 *
 * The platform DPIA (document A, #976) covers the DESIGN of payroll. Each
 * deployment still has to answer what only it can: its purposes, headcount,
 * retention, processors, cross-border transfers, DPO position, employee notice
 * and, through owner decision O5, the legal role of the operator. That answer
 * is the per-deployment ADDENDUM (document B,
 * `docs/awcms/dpia-addendum-hr-payroll-template.md`). Without a control, a
 * deployment could switch payroll on the day the module ships and the addendum
 * would be a document nobody was made to write.
 *
 * ## The control
 *
 * `hr_payroll` cannot be ENABLED for a tenant, and its guarded endpoints refuse
 * every request, until the controller has adopted BOTH the DPIA (document A) and
 * the addendum (owner decision of 27 December 2026, Issue #1449), and the
 * deployment has recorded it:
 *
 * | Variable                          | Meaning                                                        |
 * | --------------------------------- | -------------------------------------------------------------- |
 * | `HR_PAYROLL_DPIA_ADDENDUM_REF`    | file stem of `docs/awcms/dpia-addenda/<ref>.md`                |
 * | `HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON` | the approval date (ISO `YYYY-MM-DD`), not in the future   |
 * | `HR_PAYROLL_DPIA_ADDENDUM_SHA256` | sha256 of that file's bytes, the version that was approved     |
 * | `HR_PAYROLL_DPIA_ADOPTED_VERSION` | version of document A the controller adopted                   |
 *
 * The adopted version must equal `PAYROLL_DPIA_VERSION`, the version of the DPIA
 * this build ships with. A new version of the DPIA closes the gate until the
 * controller adopts it: an upgrade that raises it turns payroll off in a running
 * deployment. So only a change that alters risk, purposes, data, recipients or
 * measures raises the version; an editorial change does not. A planned measure
 * that becomes built does not either, when no score changes and no other measure
 * gets weaker. A test pins the
 * digest of the document, so every edit is decided one way or the other.
 *
 * Two layers, because the process that serves requests has no `docs/`
 * directory (the production image carries `dist/` only):
 *
 * 1. **Runtime** (this file, called by `enableTenantModule` and by the
 *    `authorizeInTransaction` chokepoint): the four variables must be present
 *    and well formed. Anything else is a refusal. No variable set is the
 *    default, and the default is "payroll off": fail closed.
 * 2. **Deploy time** (`scripts/lib/payroll-addendum-artifact.ts`, run by
 *    `bun run config:validate` and `bun run security:readiness`): the artifact
 *    exists, its bytes hash to the recorded digest, and its gate record says
 *    `status: approved`, follows the current template, names a controller
 *    signatory and the O5 outcome, and records the adoption of document A: its
 *    version (equal to the version the DPIA document states), the adoption date
 *    (not before the date of that version, not after the approval) and the
 *    adopter's role. A key given twice or a second gate record heading is
 *    refused; lines in a code fence or an HTML comment are not read. No unfilled `[[...]]` placeholder may be left. A
 *    counsel review is optional; a date given for it must be a real date that is
 *    not in the future. Editing the file after approval changes the digest, so
 *    the gate goes red until the controller re-approves and the digest is
 *    updated. Problem messages name keys and never repeat what the record says,
 *    so no name reaches a log.
 *
 * What this does NOT prove: that the signatory is who the record says, or that
 * the content is legally adequate. It proves the deployment cannot go live
 * WITHOUT a completed, signed-off, unmodified document. Legal sufficiency stays
 * with the controller (decision K13).
 *
 * ## Why the chokepoint as well as the enable path
 *
 * `awcms_tenant_modules` treats "no row" as ENABLED (`sql/008`). For a module
 * that arrives enabled-by-default, a gate only on the enable endpoint would be
 * decorative: the tenant never enables anything. The chokepoint refusal does
 * not depend on any row.
 *
 * A job or an event consumer of a gated module does not pass the chokepoint, so
 * it has to call `evaluatePayrollAddendumRequirement` itself
 * (`tests/payroll-dpia-addendum-gate.test.ts`). When the first such job exists,
 * the job environment allowlist has to carry the four variables; until then it
 * does not.
 *
 * Zero imports: `access-guard`, `module-management`, and the two gate scripts
 * all import this without a cycle.
 */

/**
 * Module keys that require an approved addendum. A key list rather than the
 * `handlesPayrollData` flag on purpose: `hr_commission` carries that flag and is
 * live, and this gate is for the module that holds pay itself (phase 3).
 * `tests/payroll-dpia-addendum-gate.test.ts` fails when a registered module key
 * mentions payroll and is not listed, so a rename cannot escape.
 */
export const PAYROLL_ADDENDUM_GATED_MODULE_KEYS: readonly string[] = [
  "hr_payroll"
];

export const PAYROLL_ADDENDUM_ENV_REF = "HR_PAYROLL_DPIA_ADDENDUM_REF";
export const PAYROLL_ADDENDUM_ENV_APPROVED_ON =
  "HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON";
export const PAYROLL_ADDENDUM_ENV_SHA256 = "HR_PAYROLL_DPIA_ADDENDUM_SHA256";
export const PAYROLL_ADDENDUM_ENV_DPIA_VERSION =
  "HR_PAYROLL_DPIA_ADOPTED_VERSION";

/** Document A, relative to the repository root. */
export const PAYROLL_DPIA_DOCUMENT = "docs/awcms/dpia-hr-payroll-phase-3.md";

/**
 * The version of document A this build accepts an adoption of. The runtime has
 * no `docs/` directory, so it is repeated here;
 * `tests/payroll-dpia-addendum-gate.test.ts` fails when it differs from the
 * version the DPIA states.
 */
export const PAYROLL_DPIA_VERSION = "2.0";

/** The date of that version, as the DPIA's header states it. */
export const PAYROLL_DPIA_VERSION_DATE = "2026-12-27";

/** The `template-version` of the current addendum template. */
export const PAYROLL_ADDENDUM_TEMPLATE_VERSION = "2";

/** Where approved addenda live, relative to the repository root. */
export const PAYROLL_ADDENDUM_DIRECTORY = "docs/awcms/dpia-addenda";

/** The `matchedPolicy` written to the decision log when the chokepoint refuses. */
export const PAYROLL_ADDENDUM_REQUIRED_POLICY =
  "payroll_dpia_addendum_required" as const;

export const PAYROLL_ADDENDUM_DENIAL_REASON =
  "Payroll cannot be used until this deployment records that the controller adopted the data-protection impact assessment and its addendum.";

/**
 * Section markers the addendum must keep (one `<!-- addendum-section: id -->`
 * line each). The template carries exactly this list, which
 * `tests/payroll-dpia-addendum-gate.test.ts` proves in both languages, so a
 * deployment that deletes a section loses the gate rather than the question.
 */
export const PAYROLL_ADDENDUM_REQUIRED_SECTIONS: readonly string[] = [
  "o5-outcome",
  "purposes-and-basis",
  "headcount-and-data",
  "retention",
  "processors-and-subprocessors",
  "cross-border-transfers",
  "operator-staff-access",
  "dpo-position",
  "employee-notice",
  "residual-risk-treatment",
  "controller-sign-off"
];

export type EnvBag = Record<string, string | undefined>;

export type PayrollAddendumRecord = {
  ref: string;
  approvedOn: string;
  sha256: string;
  dpiaVersion: string;
};

export type PayrollAddendumEnvResult =
  | { ok: true; record: PayrollAddendumRecord }
  | { ok: false; configured: boolean; problems: string[] };

const REF_PATTERN = /^[a-z0-9][a-z0-9-]{2,63}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRealIsoDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00.000Z`);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export function isPayrollAddendumGatedModule(moduleKey: string): boolean {
  return PAYROLL_ADDENDUM_GATED_MODULE_KEYS.includes(moduleKey);
}

/**
 * Read and validate the four variables. `configured` is `true` when ANY of them
 * is non-empty, so `config:validate` can tell "payroll deliberately off" (no
 * variable: fine) from "half set" (always an error).
 */
export function readPayrollAddendumFromEnv(
  env: EnvBag,
  now: Date = new Date()
): PayrollAddendumEnvResult {
  const ref = (env[PAYROLL_ADDENDUM_ENV_REF] ?? "").trim();
  const approvedOn = (env[PAYROLL_ADDENDUM_ENV_APPROVED_ON] ?? "").trim();
  const sha256 = (env[PAYROLL_ADDENDUM_ENV_SHA256] ?? "").trim();
  const dpiaVersion = (env[PAYROLL_ADDENDUM_ENV_DPIA_VERSION] ?? "").trim();
  const configured =
    ref !== "" || approvedOn !== "" || sha256 !== "" || dpiaVersion !== "";
  const problems: string[] = [];

  if (!configured) {
    return {
      ok: false,
      configured,
      problems: [
        `${PAYROLL_ADDENDUM_ENV_REF}, ${PAYROLL_ADDENDUM_ENV_APPROVED_ON}, ${PAYROLL_ADDENDUM_ENV_SHA256} and ${PAYROLL_ADDENDUM_ENV_DPIA_VERSION} are not set.`
      ]
    };
  }

  if (!REF_PATTERN.test(ref)) {
    problems.push(
      `${PAYROLL_ADDENDUM_ENV_REF} must be the file stem of an addendum under ${PAYROLL_ADDENDUM_DIRECTORY}/ (lowercase letters, digits and hyphens, 3 to 64 characters).`
    );
  }

  if (!isRealIsoDate(approvedOn)) {
    problems.push(
      `${PAYROLL_ADDENDUM_ENV_APPROVED_ON} must be a real ISO date (YYYY-MM-DD).`
    );
  } else if (approvedOn > now.toISOString().slice(0, 10)) {
    problems.push(
      `${PAYROLL_ADDENDUM_ENV_APPROVED_ON} is in the future: an addendum cannot have been approved yet.`
    );
  }

  if (!SHA256_PATTERN.test(sha256)) {
    problems.push(
      `${PAYROLL_ADDENDUM_ENV_SHA256} must be the lowercase 64-character sha256 of the approved addendum file.`
    );
  }

  if (dpiaVersion !== PAYROLL_DPIA_VERSION) {
    problems.push(
      `${PAYROLL_ADDENDUM_ENV_DPIA_VERSION} must be ${PAYROLL_DPIA_VERSION}, the current version of ${PAYROLL_DPIA_DOCUMENT}. Either the controller has to adopt version ${PAYROLL_DPIA_VERSION}, or unset the four variables (payroll off).`
    );
  }

  return problems.length > 0
    ? { ok: false, configured, problems }
    : { ok: true, record: { ref, approvedOn, sha256, dpiaVersion } };
}

export type PayrollAddendumDenial = {
  reason: string;
  matchedPolicy: typeof PAYROLL_ADDENDUM_REQUIRED_POLICY;
};

/**
 * `null` when there is no objection; a denial when the module is gated and the
 * deployment has not recorded a well-formed addendum. Same shape as
 * `evaluateEntitlementRequirement`: there is no boolean, so no call site can
 * read "this layer had nothing to say" as "approved".
 */
export function evaluatePayrollAddendumRequirement(
  moduleKey: string,
  env: EnvBag,
  now: Date = new Date()
): PayrollAddendumDenial | null {
  if (!isPayrollAddendumGatedModule(moduleKey)) {
    return null;
  }

  return readPayrollAddendumFromEnv(env, now).ok
    ? null
    : {
        reason: PAYROLL_ADDENDUM_DENIAL_REASON,
        matchedPolicy: PAYROLL_ADDENDUM_REQUIRED_POLICY
      };
}

// ---------------------------------------------------------------------------
// The artifact (pure parsing; the file read and the hash live in the script)
// ---------------------------------------------------------------------------

export type PayrollAddendumGateRecord = Record<string, string>;

const GATE_HEADING = /^##\s+(?:gate record|catatan gerbang)\b/i;

/** The lines a reader sees as text: no code fence, no HTML comment. */
function proseLines(markdown: string): string[] {
  const lines: string[] = [];
  let fence: string | null = null;
  let comment = false;

  for (let line of markdown.split("\n")) {
    if (fence !== null) {
      const closing = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];

      if (closing?.startsWith(fence)) {
        fence = null;
      }
      continue;
    }

    if (comment) {
      const end = line.indexOf("-->");

      if (end === -1) {
        continue;
      }
      comment = false;
      line = line.slice(end + 3);
    }

    line = line.replace(/<!--.*?-->/g, "");

    const start = line.indexOf("<!--");

    if (start !== -1) {
      comment = true;
      line = line.slice(0, start);
    }

    const opening = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];

    if (opening) {
      fence = opening;
      continue;
    }

    lines.push(line);
  }

  return lines;
}

/** The `- key: value` entries of the gate record, up to the next heading. */
function gateRecordEntries(lines: readonly string[]): [string, string][] {
  const entries: [string, string][] = [];
  let inside = false;

  for (const line of lines) {
    if (GATE_HEADING.test(line)) {
      inside = true;
      continue;
    }

    if (inside && /^#{1,6}\s/.test(line)) {
      break;
    }

    const match = /^-\s+([a-z0-9-]+):\s*(.*?)\s*$/i.exec(line);

    if (inside && match) {
      entries.push([match[1]!.toLowerCase(), match[2]!]);
    }
  }

  return entries;
}

/** The `## Gate record` section as a map. Keys are lowercased. */
export function parsePayrollAddendumGateRecord(
  markdown: string
): PayrollAddendumGateRecord {
  return Object.fromEntries(gateRecordEntries(proseLines(markdown)));
}

/** A record that can be read two ways is refused. No key or value is echoed. */
function gateRecordStructureProblems(markdown: string): string[] {
  const lines = proseLines(markdown);
  const keys = gateRecordEntries(lines).map(([key]) => key);
  const problems: string[] = [];

  if (lines.filter((line) => GATE_HEADING.test(line)).length > 1) {
    problems.push("The gate record heading appears more than once.");
  }

  if (new Set(keys).size !== keys.length) {
    problems.push("A gate record key is given more than once.");
  }

  return problems;
}

const PLACEHOLDER = /^(?:|tbd|todo|n\/a|-|<.*>|\[\[.*\]\])$/i;

function filled(value: string | undefined): value is string {
  return value !== undefined && !PLACEHOLDER.test(value.trim());
}

/**
 * The version a DPIA states in its header table (`| Version | **X.Y** ... |`),
 * or `null`. The Indonesian mirror uses `Versi`.
 */
export function parsePayrollDpiaVersion(markdown: string): string | null {
  const match = /^\|\s*Versi(?:on)?\s*\|\s*\*\*(\d+\.\d+)\*\*/m.exec(markdown);

  return match ? match[1]! : null;
}

/**
 * Problems with the addendum file content, `[]` when it is acceptable. Pure: the
 * caller supplies both texts and the digest it computed. No message repeats a
 * value of the record: it may hold a name.
 */
export function payrollAddendumArtifactProblems(input: {
  markdown: string;
  actualSha256: string;
  expected: PayrollAddendumRecord;
  /** Document A, or `null` when this checkout does not have it. */
  dpiaMarkdown: string | null;
  now?: Date;
}): string[] {
  const { markdown, actualSha256, expected, dpiaMarkdown } = input;
  const today = (input.now ?? new Date()).toISOString().slice(0, 10);
  const problems: string[] = [];

  if (actualSha256 !== expected.sha256) {
    problems.push(
      `${PAYROLL_ADDENDUM_DIRECTORY}/${expected.ref}.md hashes to ${actualSha256}, not the recorded ${PAYROLL_ADDENDUM_ENV_SHA256}. The file changed after approval: the controller must re-approve it and the digest must be updated.`
    );
  }

  const gate = parsePayrollAddendumGateRecord(markdown);

  problems.push(...gateRecordStructureProblems(markdown));

  if (gate["template-version"] !== PAYROLL_ADDENDUM_TEMPLATE_VERSION) {
    problems.push(
      `Gate record 'template-version' is not ${PAYROLL_ADDENDUM_TEMPLATE_VERSION}: copy the current template and have the controller adopt and approve the addendum again.`
    );
  }

  if ((gate.status ?? "").toLowerCase() !== "approved") {
    problems.push(`Gate record 'status' is not "approved".`);
  }

  if (!["A", "B"].includes((gate["o5-outcome"] ?? "").toUpperCase())) {
    problems.push(
      "Gate record 'o5-outcome' must be A (operator is processor) or B (joint controller or other, as the DPIA decides)."
    );
  }

  for (const key of [
    "controller-signed-by",
    "controller-signed-on",
    "dpia-adopted-by-role"
  ]) {
    if (!filled(gate[key])) {
      problems.push(`Gate record '${key}' is missing or still a placeholder.`);
    }
  }

  for (const key of ["controller-signed-on", "approved-on"]) {
    if (filled(gate[key]) && !isRealIsoDate(gate[key]!)) {
      problems.push(`Gate record '${key}' is not an ISO date (YYYY-MM-DD).`);
    }
  }

  const adoptedOn = gate["dpia-adopted-on"] ?? "";
  const approved = gate["approved-on"] ?? "";

  if (
    !isRealIsoDate(adoptedOn) ||
    adoptedOn > today ||
    adoptedOn < PAYROLL_DPIA_VERSION_DATE ||
    (isRealIsoDate(approved) && adoptedOn > approved)
  ) {
    problems.push(
      `Gate record 'dpia-adopted-on' must be the ISO date (YYYY-MM-DD) on which the controller adopted the DPIA: not before ${PAYROLL_DPIA_VERSION_DATE} (the date of version ${PAYROLL_DPIA_VERSION}), not after 'approved-on' and not in the future.`
    );
  }

  const signedOn = gate["controller-signed-on"] ?? "";

  if (isRealIsoDate(signedOn) && signedOn > today) {
    problems.push("Gate record 'controller-signed-on' is in the future.");
  }

  // Optional: absent or "none". A date that is given has to be a possible one.
  const counsel = gate["counsel-reviewed-on"];

  if (
    counsel !== undefined &&
    counsel.toLowerCase() !== "none" &&
    (!isRealIsoDate(counsel) || counsel > today)
  ) {
    problems.push(
      `Gate record 'counsel-reviewed-on' must be "none", or an ISO date (YYYY-MM-DD) that is not in the future.`
    );
  }

  const currentDpia =
    dpiaMarkdown === null ? null : parsePayrollDpiaVersion(dpiaMarkdown);

  if (currentDpia === null) {
    problems.push(
      `${PAYROLL_DPIA_DOCUMENT} is not in this checkout or states no version, so the adopted version cannot be checked.`
    );
  } else if (gate["dpia-version"] !== currentDpia) {
    problems.push(
      `Gate record 'dpia-version' is not ${currentDpia}, the current version of ${PAYROLL_DPIA_DOCUMENT}: the controller must adopt that version.`
    );
  }

  if (gate["dpia-version"] !== expected.dpiaVersion) {
    problems.push(
      `Gate record 'dpia-version' does not match ${PAYROLL_ADDENDUM_ENV_DPIA_VERSION}.`
    );
  }

  if (gate["approved-on"] !== expected.approvedOn) {
    problems.push(
      `Gate record 'approved-on' does not match ${PAYROLL_ADDENDUM_ENV_APPROVED_ON} (${expected.approvedOn}).`
    );
  }

  for (const section of PAYROLL_ADDENDUM_REQUIRED_SECTIONS) {
    if (!markdown.includes(`<!-- addendum-section: ${section} -->`)) {
      problems.push(`Required section marker "${section}" is missing.`);
    }
  }

  const leftover = [...markdown.matchAll(/\[\[[^\]]*\]\]/g)];

  if (leftover.length > 0) {
    const line = markdown.slice(0, leftover[0]!.index).split("\n").length;

    problems.push(
      `${leftover.length} unfilled placeholder(s) remain (the first on line ${line}).`
    );
  }

  return problems;
}
