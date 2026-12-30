/**
 * The three non-OAuth WRITE forms of `/admin/channel-accounts` gate against the
 * endpoints they drive (Issue #1154, ADR-0148 UP-08): register a token or device
 * account (`accounts.create`), who may operate an account (`assignments.assign`)
 * and the capability evidence form (`capabilities.configure`).
 *
 * Sibling of `admin-channel-accounts-page-contract.test.ts`, for the same silent
 * failure (a control gated on a key nothing seeds hides from everyone, the owner
 * included) and for the properties this issue makes load-bearing:
 *
 * - each key is DECLARED, SEEDED, ENFORCED by the endpoint behind the control,
 *   and no longer sits in the "not yet screened" ledger;
 * - NO credential is entered, kept or sent: the registration form has no secret
 *   field and its request body carries none; the evidence reference is a plain
 *   reference field;
 * - the capability form has a REVIEW step: the first submit sends nothing;
 * - every mutation the browser module sends carries an `Idempotency-Key`;
 * - every error code the module maps is one an endpoint really emits.
 *
 * Plus the pure rules (`channel-accounts-write.ts`). No database, no network.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import { stripComments } from "../scripts/lib/source-text";
import { NOT_YET_SCREENED } from "../scripts/admin-screen-coverage-ledger";
import {
  ALL_EVIDENCE_KINDS,
  CONTRACT_ONLY_EVIDENCE_KINDS,
  capabilityFormRows,
  evidenceKindsFor,
  connectionFieldKey,
  isUuid,
  parentFieldKey,
  parseRegistrationChoice,
  registrationChoices,
  stateNeedsEvidence
} from "../src/lib/ui/channel-accounts-write";
import { CHANNEL_ACCOUNTS_GUARDS } from "../src/modules/channel-accounts/domain/channel-accounts-constants";
import { CONTRACT_EVIDENCE_KINDS } from "../src/modules/channel-accounts/domain/provider-matrix";
import type { CapabilityView } from "../src/modules/channel-accounts/application/capability-directory";

const LIST_PAGE = "src/pages/admin/channel-accounts.astro";
const DETAIL_PAGE = "src/pages/admin/channel-accounts/[id].astro";
const CLIENT = "src/lib/ui/channel-accounts-write-client.ts";
const read = (path: string) => stripComments(readFileSync(path, "utf8"));
const list = read(LIST_PAGE);
const detail = read(DETAIL_PAGE);
const client = read(CLIENT);
const writeScreen = read(
  "src/modules/channel-accounts/application/account-write-screen.ts"
);

function literalGuard(source: string, name: string) {
  const match = new RegExp(
    `const ${name} = \\{\\s*moduleKey: "([a-z_]+)",\\s*activityCode: "([a-z_]+)",\\s*action: "([a-z_]+)"\\s*\\} as const;`
  ).exec(source);

  expect(match).not.toBeNull();

  return { moduleKey: match![1], activityCode: match![2], action: match![3] };
}

describe("the write forms gate on keys that really exist", () => {
  test("each literal guard equals the module's own guard constant", () => {
    expect(literalGuard(list, "CONNECT_GUARD")).toEqual(
      CHANNEL_ACCOUNTS_GUARDS.connect
    );
    expect(literalGuard(detail, "ASSIGN_GUARD")).toEqual(
      CHANNEL_ACCOUNTS_GUARDS.manageAssignments
    );
    expect(literalGuard(detail, "CAPABILITY_GUARD")).toEqual(
      CHANNEL_ACCOUNTS_GUARDS.grantCapability
    );
  });

  test("every key is DECLARED by its module and SEEDED by a migration", () => {
    const declared = new Set<string>();

    for (const module of listModules()) {
      for (const permission of module.permissions ?? []) {
        declared.add(
          `${module.key}.${permission.activityCode}.${permission.action}`
        );
      }
    }

    const seed = read("sql/319_awcms_channel_accounts_permissions.sql");

    for (const [activity, action] of [
      ["accounts", "create"],
      ["assignments", "assign"],
      ["capabilities", "configure"]
    ] as const) {
      expect(declared.has(`channel_accounts.${activity}.${action}`)).toBe(true);
      expect(seed).toContain(`'channel_accounts', '${activity}', '${action}'`);
    }
  });

  test("each endpoint enforces the key the screen assumes", () => {
    const expectations: [string, string][] = [
      [
        "src/pages/api/v1/channel-accounts/accounts/index.ts",
        "CHANNEL_ACCOUNTS_GUARDS.connect"
      ],
      [
        "src/pages/api/v1/channel-accounts/accounts/[id]/assignments/index.ts",
        "CHANNEL_ACCOUNTS_GUARDS.manageAssignments"
      ],
      [
        "src/pages/api/v1/channel-accounts/accounts/[id]/assignments/[assignmentId].ts",
        "CHANNEL_ACCOUNTS_GUARDS.manageAssignments"
      ],
      [
        "src/pages/api/v1/channel-accounts/accounts/[id]/access-mode.ts",
        "CHANNEL_ACCOUNTS_GUARDS.manageAssignments"
      ],
      [
        "src/pages/api/v1/channel-accounts/accounts/[id]/capabilities/[capability].ts",
        "CHANNEL_ACCOUNTS_GUARDS.grantCapability"
      ]
    ];

    for (const [route, guard] of expectations) {
      expect(read(route)).toContain(guard);
    }
  });

  test("the capability form needs OWNER of the account, as the endpoint does", () => {
    expect(writeScreen).toMatch(/G\.grantCapability,\s*"owner"/);
    expect(
      read(
        "src/pages/api/v1/channel-accounts/accounts/[id]/capabilities/[capability].ts"
      )
    ).toMatch(/CHANNEL_ACCOUNTS_GUARDS\.grantCapability,\s*"owner"/);
  });

  test("the people list is loaded only behind the chokepoint's answer for assign", () => {
    expect(writeScreen).toContain("await can(asRequest(G.manageAssignments))");
    expect(writeScreen).toContain("await can(asRequest(G.grantCapability))");
    // The page never decides from raw RBAC.
    expect(list).not.toContain("ssr.permissions.has");
    expect(detail).not.toContain("ssr.permissions.has");
  });

  test("the three keys left the not-yet-screened ledger", () => {
    for (const key of [
      "channel_accounts.accounts.create",
      "channel_accounts.assignments.assign",
      "channel_accounts.capabilities.configure"
    ]) {
      expect(NOT_YET_SCREENED).not.toContain(key);
    }
  });
});

describe("no credential is entered, kept or sent by the write forms", () => {
  const registerForm = list.slice(
    list.indexOf('id="channel-register-form"'),
    list.indexOf('id="channel-register-i18n"')
  );

  test("the registration form has no password or secret field", () => {
    expect(registerForm.length).toBeGreaterThan(200);
    expect(registerForm).not.toContain('type="password"');
    expect(registerForm).not.toMatch(
      /<input[^>]*(secret|token|credential|password)/i
    );
  });

  test("the registration request body carries no credential field", () => {
    // The body starts with exactly the five identifying fields (the identity is
    // left out under an authorization that names it); the only keys
    // added afterwards come from the related lists' `data-k` (a parent, an
    // authorisation, a business scope), each a reference to something that
    // already exists, never a secret.
    expect(client).toMatch(
      /const body: Record<string, unknown> = \{\s*provider,\s*accountKind,\s*authMode,\s*\.\.\.\(fromConnection \? \{\} : \{ externalId \}\),\s*displayName\s*\};/
    );

    const keys = [...registerForm.matchAll(/data-k="([A-Za-z]+)"/g)].map(
      (match) => match[1]
    );

    expect([...new Set(keys)].sort()).toEqual([
      "businessScope",
      "connectionId",
      "parentAccountId"
    ]);
    expect(client).not.toMatch(/body\[(?!key\b)/);
  });

  test("the browser module keeps nothing in storage, a URL or a cookie", () => {
    for (const forbidden of [
      "localStorage",
      "sessionStorage",
      "document.cookie",
      "indexedDB"
    ]) {
      expect(client).not.toContain(forbidden);
    }

    // The only thing put in a URL is an allow-listed notice key, or a UUID the
    // server returned and the module verified.
    expect(client).toContain("?notice=${notice}");
    expect(client).toContain("UUID.test(id)");
  });

  test("every success notice the module sets is one the detail page declares", () => {
    const keys = [...client.matchAll(/reloadWith\("([a-z-]+)"\)/g)].map(
      (match) => match[1]!
    );

    expect(keys.length).toBeGreaterThanOrEqual(6);

    for (const key of new Set(keys)) {
      expect(detail).toContain(`"${key}"`);
    }
  });
});

describe("the capability form reviews before it records", () => {
  const submit = client.slice(
    client.indexOf('onSubmit("channel-account-capability-form"'),
    client.indexOf('onAction("#channel-account-cap-back"')
  );
  const confirm = client.slice(
    client.indexOf('onAction("#channel-account-cap-confirm"')
  );

  test("the first submit validates and shows a summary, and sends nothing", () => {
    expect(submit.length).toBeGreaterThan(200);
    expect(submit).not.toContain("sendJson");
    expect(submit).toContain("review.hidden = false");
  });

  test("only the confirm action sends the PUT, to the capability endpoint", () => {
    expect(confirm).toContain('sendJson("PUT", url, body');
    expect(confirm).toContain("/capabilities/${capability}");
    expect(detail).toContain('id="channel-account-cap-review"');
    expect(detail).toContain("Confirm and record");
    expect(detail).toContain("Back to edit");
  });

  test("a capability the provider does not offer stays in the picker, disabled", () => {
    expect(detail).toContain("formRows.map(");
    expect(detail).toContain("disabled={row.disabled}");
    expect(detail).not.toMatch(/formRows\s*\.filter\(/);
  });

  test("the evidence reference says it is a reference, never a secret", () => {
    expect(detail).toContain("Never paste a token or a password here");
  });
});

describe("assignments: additive, and opening to the tenant is typed", () => {
  test("opening to the whole tenant is confirmed by typing the account name", () => {
    expect(detail).toContain("Type the account name to confirm");
    expect(client).toContain("confirmationMatches(");
    expect(client).toContain('mode === "tenant_wide"');
  });

  test("the last-owner refusal is stated next to the people list", () => {
    expect(detail).toContain("The last owner of an assigned account cannot");
    expect(client).toContain('case "LAST_OWNER"');
  });

  test("the picker offers people through the shared eligibility query, not a directory", () => {
    expect(writeScreen).toContain("listEligibleStaff(");
    expect(writeScreen).toContain('"channel_accounts.accounts.read"');
  });
});

describe("mutations are idempotent and their errors are real codes", () => {
  test("every send in the browser module carries an Idempotency-Key", () => {
    const sends = [
      ...client.matchAll(
        /send(?:Json|JsonForData)(?:<[^>]*>)?\(\s*"(?:PUT|POST|DELETE)"/g
      )
    ];
    const withKey = [...client.matchAll(/"Idempotency-Key":/g)];

    // The step-up route reads no Idempotency-Key, so that send carries none.
    const stepUps = [...client.matchAll(/"\/api\/v1\/auth\/mfa\/step-up"/g)];

    expect(sends.length).toBeGreaterThanOrEqual(6);
    expect(withKey.length).toBe(sends.length - stepUps.length);
  });

  test("the endpoints the module calls are the ones that exist", () => {
    expect(client).toContain('"/api/v1/channel-accounts/accounts"');
    expect(client).toContain("${ACCOUNTS_URL}/${accountId}/assignments");
    expect(client).toContain(
      "${ACCOUNTS_URL}/${accountId}/assignments/${assignmentId}"
    );
    expect(client).toContain("${ACCOUNTS_URL}/${accountId}/access-mode");
    expect(client).toContain(
      '"/api/v1/channel-accounts/connections/oauth/start"'
    );
    expect(client).toContain("${ACCOUNTS_URL}/${accountId}/connection");
  });

  const emitters = [
    "src/pages/api/v1/channel-accounts/accounts/index.ts",
    "src/pages/api/v1/channel-accounts/connections/oauth/start.ts",
    "src/pages/api/v1/channel-accounts/accounts/[id]/connection.ts",
    "src/modules/channel-accounts/application/account-connection-directory.ts",
    "src/pages/api/v1/auth/mfa/step-up.ts",
    "src/modules/identity-access/application/mfa-session-assurance.ts",
    "src/modules/identity-access/application/mfa.ts",
    "src/modules/channel-accounts/application/connection-directory.ts",
    "src/pages/api/v1/channel-accounts/accounts/[id]/assignments/index.ts",
    "src/pages/api/v1/channel-accounts/accounts/[id]/assignments/[assignmentId].ts",
    "src/pages/api/v1/channel-accounts/accounts/[id]/access-mode.ts",
    "src/pages/api/v1/channel-accounts/accounts/[id]/capabilities/[capability].ts",
    "src/modules/channel-accounts/application/channel-accounts-route-support.ts",
    "src/modules/channel-accounts/application/account-directory.ts",
    "src/modules/channel-accounts/application/capability-directory.ts",
    "src/modules/channel-accounts/domain/provider-matrix.ts",
    "src/modules/identity-access/application/access-guard.ts",
    "src/modules/_shared/tenant-route.ts"
  ]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  const codes = [...client.matchAll(/case "([A-Z_]+)":/g)].map(
    (match) => match[1]!
  );

  test("the module maps the codes these forms can meet", () => {
    for (const code of [
      "LAST_OWNER",
      "OWNER_REQUIRED",
      "ACCOUNT_ALREADY_REGISTERED",
      "EXTERNAL_ID_INVALID",
      "IDEMPOTENCY_CONFLICT",
      "RESOURCE_NOT_FOUND",
      "ACCESS_DENIED",
      "ACCOUNT_STATE_INVALID",
      "PROVIDER_RESTRICTED",
      "PROVIDER_NOT_OFFERED"
    ]) {
      expect(codes).toContain(code);
    }
  });

  test("no case is a phantom: each appears as a code in an endpoint's source", () => {
    const phantoms = codes.filter((code) => !emitters.includes(`"${code}"`));

    expect(phantoms).toEqual([]);
  });

  test("each action shows its error next to itself", () => {
    expect(list).toContain('id="channel-register-error"');

    for (const name of ["assign", "mode", "capability"]) {
      expect(detail).toContain(`id="channel-account-error-${name}"`);
    }
  });
});

describe("the list reads health and capabilities as ONE batch, and the form shows only what applies", () => {
  test("the list never reads health or capabilities per row", () => {
    // The detail page's per-account reads would be 3 statements per row (an
    // N+1 over up to 200 accounts); the list asks the batch read model once.
    expect(list).not.toContain("fetchAccountHealth");
    expect(list).not.toContain("listAccountCapabilities");
    expect([...list.matchAll(/listAccountSummaries\(/g)]).toHaveLength(1);
    expect(list).not.toMatch(
      /(?:for\s*\(|\.map\(|\.forEach\()[^]{0,300}listAccountSummaries\(/
    );
  });

  test("an account nobody reported on is shown as not reported, never as healthy", () => {
    expect(list).toContain('t("Not reported")');
    // The only place a health state becomes a label is behind the "has a
    // report" branch.
    expect(list).toMatch(
      /summaries\[account\.id\]\?\.health \? \([^]*channelHealthStateLabel[^]*\) : \([^]*Not reported/
    );
  });

  test("the table's column count equals the empty state's colspan", () => {
    const head = list.slice(list.indexOf("<thead>"), list.indexOf("</thead>"));
    const columns =
      [...head.matchAll(/<SortableHeader/g)].length +
      [...head.matchAll(/<th scope="col"/g)].length;

    expect(columns).toBe(8);
    expect(list).toContain("colspan={8}");
  });

  test("a hidden related list is disabled, so it is neither validated nor sent", () => {
    expect(client).toContain("select.disabled = !on;");
    expect(client).toContain("select.required = on;");
    expect(client).toMatch(
      /querySelectorAll<HTMLSelectElement>\(\s*"select\[data-k\]:not\(:disabled\)"/
    );
    // Every related list starts hidden AND disabled in the markup.
    for (const key of ["parentAccountId", "connectionId"]) {
      expect(list).toMatch(new RegExp(`data-k="${key}"[^>]*\\bdisabled\\b`));
    }
    expect(list).toMatch(/data-for=\{group\.key\} hidden/);
  });

  test("the parent's scope is decided with the CONNECT guard the endpoint applies, not the read guard", () => {
    const call = list.slice(
      list.indexOf("listParentCandidates(tx"),
      list.indexOf("listParentCandidates(tx") + 600
    );

    expect(call).toContain("scopeCoveredFor(context, CONNECT_GUARD, scope");
    expect(call).not.toContain("READ_GUARD");
  });

  test("a scope-confined caller must pick a scope; the form says so instead of offering a tenant-wide one", () => {
    expect(list).toContain("required={registrationScopes.confined}");
    expect(list).toContain("cannotRegisterForScope");
  });
});

describe("registration choices", () => {
  const choices = registrationChoices();

  test("a StarSender device is offered, with the method it really uses", () => {
    expect(choices).toContainEqual({
      value: "starsender|device|device_key",
      provider: "starsender",
      accountKind: "device",
      authMode: "device_key",
      parentKind: null
    });
  });

  test("no OAuth method, child kind, phase-gated or unregistrable provider is offered", () => {
    expect(choices.length).toBeGreaterThan(0);

    for (const choice of choices) {
      expect(choice.authMode).not.toBe("oauth2");
      expect(choice.accountKind).not.toBe("waba_phone_number");
    }

    for (const provider of ["facebook", "instagram", "website"]) {
      expect(choices.some((choice) => choice.provider === provider)).toBe(
        false
      );
    }
  });

  test("a child kind needs a parent, an OAuth method needs an active authorisation: offered only when one exists", () => {
    const none = { parents: new Set<string>(), connections: new Set<string>() };

    // Nothing to hang it on: not offered, so the form cannot be submitted empty.
    expect(registrationChoices(none)).toEqual(registrationChoices());

    const withParent = registrationChoices({
      parents: new Set([
        "whatsapp_cloud:waba",
        "telegram:bot",
        "mailketing:esp_account"
      ]),
      connections: new Set()
    });

    expect(withParent).toContainEqual({
      value: "whatsapp_cloud|waba_phone_number|api_token",
      provider: "whatsapp_cloud",
      accountKind: "waba_phone_number",
      authMode: "api_token",
      parentKind: "waba"
    });
    expect(
      withParent.some(
        (choice) =>
          choice.provider === "telegram" && choice.accountKind === "channel"
      )
    ).toBe(true);
    // A parent alone does not make an OAuth choice appear.
    expect(withParent.some((choice) => choice.authMode === "oauth2")).toBe(
      false
    );

    const withConnection = registrationChoices({
      parents: new Set(),
      connections: new Set(["facebook"])
    });

    expect(withConnection).toContainEqual({
      value: "facebook|page|oauth2",
      provider: "facebook",
      accountKind: "page",
      authMode: "oauth2",
      parentKind: null
    });
    // Only the provider that has an authorisation.
    expect(
      withConnection
        .filter((choice) => choice.authMode === "oauth2")
        .map((choice) => choice.provider)
    ).toEqual(["facebook"]);
  });

  test("a phase-gated or unregistrable provider is never offered, whatever exists", () => {
    const everything = registrationChoices({
      parents: new Set([
        "whatsapp_cloud:waba",
        "telegram:bot",
        "mailketing:esp_account",
        "x:any"
      ]),
      connections: new Set(["x", "line", "website", "facebook"])
    });

    for (const provider of ["x", "line", "website"]) {
      expect(everything.some((choice) => choice.provider === provider)).toBe(
        false
      );
    }
  });

  test("the form's field-group keys are the strings the browser module rebuilds", () => {
    expect(parentFieldKey("whatsapp_cloud", "waba")).toBe(
      "parent:whatsapp_cloud:waba"
    );
    expect(connectionFieldKey("facebook")).toBe("conn:facebook");
    // The module builds the same two shapes from the chosen option.
    expect(client).toContain("`parent:${provider}:${parentKind}`");
    expect(client).toContain("`conn:${provider}`");
  });

  test("a value is parsed back only if the form offered it", () => {
    expect(
      parseRegistrationChoice("starsender|device|device_key")
    ).not.toBeNull();
    expect(parseRegistrationChoice("starsender|device|oauth2")).toBeNull();
    expect(parseRegistrationChoice("")).toBeNull();
  });
});

describe("capability form rules", () => {
  const view = (
    capability: string,
    matrixCell: CapabilityView["matrixCell"],
    state: CapabilityView["state"] = "absent"
  ): CapabilityView =>
    ({
      capability,
      matrixCell,
      state,
      evidenceKind: null,
      evidenceRef: null,
      matrixVersion: null,
      verifiedAt: null,
      effective: { allowed: false, code: "CAPABILITY_NOT_GRANTED" }
    }) as unknown as CapabilityView;

  test("nothing is filtered out; the cells that can never be granted are disabled", () => {
    const rows = capabilityFormRows([
      view("reply", "candidate"),
      view("publish", "not_offered"),
      view("ads", "restricted"),
      view("leads", "unverified"),
      view("dm", "barred")
    ]);

    expect(rows.map((row) => row.capability)).toEqual([
      "reply",
      "publish",
      "ads",
      "leads",
      "dm"
    ]);
    expect(rows.map((row) => row.disabled)).toEqual([
      false,
      true,
      false,
      true,
      true
    ]);
    expect(rows.map((row) => row.restricted)).toEqual([
      false,
      false,
      true,
      false,
      false
    ]);
  });

  test("a restricted cell accepts exactly the matrix's contract evidence kinds", () => {
    expect([...CONTRACT_ONLY_EVIDENCE_KINDS].map(String).sort()).toEqual(
      [...CONTRACT_EVIDENCE_KINDS].map(String).sort()
    );
    expect(evidenceKindsFor(true)).toEqual([...CONTRACT_ONLY_EVIDENCE_KINDS]);
    expect(evidenceKindsFor(false)).toEqual([...ALL_EVIDENCE_KINDS]);
  });

  test("evidence is needed to grant and for nothing else", () => {
    expect(stateNeedsEvidence("granted")).toBe(true);
    expect(stateNeedsEvidence("denied")).toBe(false);
    expect(stateNeedsEvidence("pending_approval")).toBe(false);
  });

  test("the detail page's evidence kinds are the endpoint's accepted set", () => {
    const validation = read(
      "src/modules/channel-accounts/domain/channel-accounts-validation.ts"
    );
    const kinds = readFileSync(
      "src/modules/channel-accounts/domain/provider-matrix.ts",
      "utf8"
    );

    for (const kind of ALL_EVIDENCE_KINDS) {
      expect(kinds).toContain(`"${kind}"`);
    }

    expect(validation).toContain("EVIDENCE_KINDS");
  });

  test("a redirect id is accepted only if it is a UUID", () => {
    expect(isUuid("0b6c1f5e-6b0e-4f4b-9d57-5c6a1c3a8f10")).toBe(true);
    expect(isUuid("../../admin")).toBe(false);
    expect(isUuid(42)).toBe(false);
  });
});
