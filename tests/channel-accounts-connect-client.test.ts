/**
 * The browser half of the connect flow, over a minimal DOM: the Connect button
 * (`mountConnect`), "Use for <account>" (`mountUseConnection`), the identity
 * field of the registration form and the notice after the provider's answer.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { restoreOnPageShow } from "../src/lib/ui/admin-form-client";
import {
  announceConnectResult,
  mountConnect,
  mountRegistration,
  mountUseConnection
} from "../src/lib/ui/channel-accounts-write-client";

class Node {
  hidden = false;
  disabled = false;
  value = "";
  textContent = "";
  focused = 0;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  focus(): void {
    this.focused += 1;
  }
  scrollIntoView(): void {}
  listeners = new Map<string, (event: unknown) => void>();
  /** The one selector `closest` answers to; unset, every selector. */
  matches: string | null = null;

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, listener);
  }
  closest(selector: string): Node | null {
    return this.matches === null || this.matches === selector ? this : null;
  }
}
class Select extends Node {}
class Button extends Node {}
class Input extends Node {}
class Form extends Node {
  parts = new Map<string, Node[]>();

  querySelector(selector: string): Node | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): Node[] {
    const found = this.parts.get(selector) ?? [];

    return selector.includes(":not(:disabled)")
      ? found.filter((node) => !node.disabled)
      : found;
  }
}

const globals = globalThis as unknown as Record<string, unknown>;
const NAMES = [
  "Element",
  "HTMLElement",
  "HTMLButtonElement",
  "HTMLSelectElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLFormElement",
  "document",
  "window",
  "FormData",
  "fetch"
];
const saved = new Map(NAMES.map((name) => [name, globals[name]]));

const elements = new Map<string, Node>();
const assigned: string[] = [];
const replaced: string[] = [];
const sent: {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}[] = [];
let answer: unknown = null;
/** Error codes the next requests answer with, in order; empty = success. */
const refusals: (string | null)[] = [];
const clicks: ((event: { target: Node }) => void)[] = [];
const click = (event: { target: Node }) =>
  clicks.forEach((listener) => listener(event));
const asked: string[] = [];
let confirms = true;

beforeAll(() => {
  globals.Element = Node;
  globals.HTMLElement = Node;
  globals.HTMLButtonElement = Button;
  globals.HTMLSelectElement = Select;
  globals.HTMLInputElement = Input;
  globals.HTMLTextAreaElement = class extends Node {};
  globals.HTMLFormElement = Form;
  globals.FormData = class {};
  globals.document = {
    documentElement: new Node(),
    getElementById: (id: string) => elements.get(id) ?? null,
    addEventListener: (type: string, listener: typeof click) => {
      if (type === "click") clicks.push(listener);
    }
  };
  globals.window = {
    addEventListener: () => {},
    location: {
      href: "https://app.test/admin/channel-accounts?connect=pending&q=a#x",
      pathname: "/admin/channel-accounts",
      assign: (url: string) => assigned.push(url)
    },
    history: {
      replaceState: (_state: unknown, _title: string, url: string) =>
        replaced.push(url)
    }
  };
  globals.fetch = async (
    url: string,
    init: { method: string; body: string; headers: Record<string, string> }
  ) => {
    sent.push({
      url,
      method: init.method,
      body: JSON.parse(init.body),
      headers: init.headers
    });

    const code = refusals.shift();

    if (code) {
      return new Response(JSON.stringify({ success: false, error: { code } }), {
        status: 403
      });
    }

    return new Response(
      JSON.stringify({
        success: true,
        data: { authorizationUrl: answer }
      }),
      { status: 200 }
    );
  };

  const words = new Node();

  words.dataset = { chooseScope: "choose a scope", failed: "failed" };
  elements.set("channel-connect-i18n", words);
  elements.set("channel-connect-error", new Node());
  mountConnect();

  const useWords = new Node();

  useWords.dataset = { codeInvalid: "invalid code", cannotUse: "cannot use" };
  elements.set("channel-use-i18n", useWords);
  elements.set("channel-use-error", new Node());
  elements.set("channel-use-stepup", new Node());
  elements.set("channel-use-stepup-for", new Node());
  elements.set("channel-use-stepup-code", new Input());
  mountUseConnection(async (message) => {
    asked.push(message);

    return confirms;
  });
});

afterAll(() => {
  // A success holds its control "until the page is left". Released while these
  // stubs still exist: the fallback timer would otherwise do it later, in
  // another file of this process, where the element classes are gone.
  restoreOnPageShow({ persisted: true });
  for (const [name, value] of saved) globals[name] = value;
});

async function press(dataset: Record<string, string>): Promise<Button> {
  const button = new Button();

  button.dataset = dataset;
  button.matches = ".js-channel-connect";
  click({ target: button });
  await Bun.sleep(5);

  return button;
}

describe("mountConnect", () => {
  test("sends the publishing purpose and the scopes, then follows https", async () => {
    answer = "https://provider.test/authorize";
    await press({ provider: "instagram", scopes: "a b" });

    expect(sent.at(-1)).toMatchObject({
      url: "/api/v1/channel-accounts/connections/oauth/start",
      body: { provider: "instagram", purpose: "publishing", scopes: ["a", "b"] }
    });
    expect(assigned).toEqual(["https://provider.test/authorize"]);
  });

  test("splits the chosen office into type and id", async () => {
    const select = new Select();

    select.value = "office:11111111-1111-1111-1111-111111111111";
    elements.set("scope", select);
    await press({ provider: "instagram", scopes: "", scopeSelectId: "scope" });

    expect(sent.at(-1)!.body).toEqual({
      provider: "instagram",
      purpose: "publishing",
      scopes: [],
      businessScope: {
        type: "office",
        id: "11111111-1111-1111-1111-111111111111"
      }
    });
  });

  test("without a chosen office nothing is sent, and the list is marked", async () => {
    const select = new Select();
    const before = sent.length;

    elements.set("scope", select);
    await press({ provider: "instagram", scopes: "", scopeSelectId: "scope" });

    expect(sent.length).toBe(before);
    expect(select.attributes.get("aria-invalid")).toBe("true");
    expect(select.attributes.get("aria-describedby")).toBe(
      "channel-connect-error"
    );
    expect(select.focused).toBe(1);
    expect(elements.get("channel-connect-error")!.textContent).toBe(
      "choose a scope"
    );
  });

  test("an address that is not https is not followed", async () => {
    const before = assigned.length;

    answer = "http://provider.test/authorize";
    const button = await press({ provider: "instagram", scopes: "a" });

    expect(assigned.length).toBe(before);
    expect(button.disabled).toBe(false);
    expect(elements.get("channel-connect-error")!.textContent).toBe("failed");
  });
});

describe("mountUseConnection", () => {
  const A = {
    accountId: "aaaaaaaa-1111-1111-1111-111111111111",
    connectionId: "aaaaaaaa-2222-2222-2222-222222222222",
    confirm: "move A?",
    stepUpPrompt: "code for A"
  };
  const B = {
    accountId: "bbbbbbbb-1111-1111-1111-111111111111",
    connectionId: "bbbbbbbb-2222-2222-2222-222222222222",
    confirm: "move B?",
    stepUpPrompt: "code for B"
  };
  const box = () => elements.get("channel-use-stepup")!;
  const input = () => elements.get("channel-use-stepup-code")!;
  const since = (at: number) => sent.slice(at).map((r) => [r.method, r.url]);
  const pressRow = async (dataset: Record<string, string>) => {
    // A new element each time: a navigation hold from an earlier success stays
    // on the one that was pressed. The state is keyed by the ids.
    const button = new Button();

    button.dataset = dataset;
    button.matches = ".js-channel-use-connection";
    click({ target: button });
    await Bun.sleep(5);
  };
  const reset = () => {
    box().hidden = true;
    input().value = "";
    confirms = true;
    refusals.length = 0;
  };
  const put = (row: typeof A) => [
    "PUT",
    `/api/v1/channel-accounts/accounts/${row.accountId}/connection`
  ];
  const STEP_UP = ["POST", "/api/v1/auth/mfa/step-up"];

  test("a declined confirmation sends nothing", async () => {
    reset();
    confirms = false;
    const at = sent.length;

    await pressRow(A);

    expect(asked.at(-1)).toBe("move A?");
    expect(sent.length).toBe(at);
  });

  test("a step-up is answered on the same button, with the ids in the PUT", async () => {
    reset();
    refusals.push("STEP_UP_REQUIRED");
    await pressRow(A);

    expect(box().hidden).toBe(false);
    expect(elements.get("channel-use-stepup-for")!.textContent).toBe(
      "code for A"
    );

    const at = sent.length;
    const questions = asked.length;

    input().value = "123456";
    await pressRow(A);

    expect(asked.length).toBe(questions);
    expect(since(at)).toEqual([STEP_UP, put(A)]);
    expect(sent.at(-1)!.body).toEqual({ connectionId: A.connectionId });
    expect(sent.at(-2)!.body).toEqual({ code: "123456" });
    expect(sent.at(-2)!.headers["Idempotency-Key"]).toBeUndefined();
    expect(input().value).toBe("");
    expect(box().hidden).toBe(true);
    expect(assigned.at(-1)).toContain(A.accountId);
  });

  test("another button starts from its own confirmation and sends no code", async () => {
    reset();
    refusals.push("STEP_UP_REQUIRED");
    await pressRow(A);
    input().value = "123456";

    const at = sent.length;

    await pressRow(B);

    expect(asked.at(-1)).toBe("move B?");
    expect(since(at)).toEqual([put(B)]);
    expect(input().value).toBe("");
  });

  test("another error after an accepted code hides the box and clears the code", async () => {
    reset();
    refusals.push("STEP_UP_REQUIRED");
    await pressRow(A);
    input().value = "123456";
    refusals.push(null, "CONNECTION_MISMATCH");
    await pressRow(A);

    expect(box().hidden).toBe(true);
    expect(input().value).toBe("");

    // The next press asks for confirmation again.
    const questions = asked.length;

    await pressRow(A);
    expect(asked.length).toBe(questions + 1);
  });

  test("a wrong code keeps the box, without the code", async () => {
    reset();
    refusals.push("STEP_UP_REQUIRED");
    await pressRow(A);
    input().value = "000000";
    refusals.push("MFA_INVALID_CODE");
    const at = sent.length;

    await pressRow(A);

    expect(since(at)).toEqual([STEP_UP]);
    expect(box().hidden).toBe(false);
    expect(input().value).toBe("");
  });
});

describe("mountRegistration under an authorization that names its account", () => {
  test("hides the identity field and sends no externalId", async () => {
    const form = new Form();
    const combo = new Select();
    const connection = new Select();
    const identity = new Node();
    const name = new Input();
    const external = new Input();
    const chosen = { dataset: { subject: "true" } as Record<string, string> };

    combo.value = "instagram|professional_account|oauth2";
    Object.assign(combo, { selectedOptions: [{ dataset: {} }] });
    connection.value = "cccccccc-3333-3333-3333-333333333333";
    connection.dataset = { k: "connectionId" };
    Object.assign(connection, { selectedOptions: [chosen] });
    name.value = "Shop";
    external.value = "typed earlier";
    for (const selector of [
      'select[data-k="connectionId"]',
      'select[data-k="connectionId"]:not(:disabled)',
      "select[data-k]:not(:disabled)"
    ]) {
      form.parts.set(selector, [connection]);
    }
    elements.set("channel-register-form", form);
    elements.set("channel-register-combo", combo);
    elements.set("channel-register-external-field", identity);
    elements.set("channel-register-external", external);
    elements.set("channel-register-name", name);
    elements.set("channel-register-error", new Node());
    elements.set("channel-register-i18n", new Node());
    mountRegistration();

    expect(identity.hidden).toBe(true);

    const at = sent.length;

    form.listeners.get("submit")!({ preventDefault: () => {} });
    await Bun.sleep(5);

    expect(sent.slice(at).map((r) => r.body)).toEqual([
      {
        provider: "instagram",
        accountKind: "professional_account",
        authMode: "oauth2",
        displayName: "Shop",
        connectionId: connection.value
      }
    ]);

    // An authorization without a subject brings the field back.
    chosen.dataset = {};
    connection.listeners.get("change")!({});
    expect(identity.hidden).toBe(false);
  });

  // Issue #1154: runs on the form mounted above.
  test("a step-up is asked for in the form, and the retry reuses the Idempotency-Key", async () => {
    restoreOnPageShow({ persisted: true });

    const form = elements.get("channel-register-form")!;
    const box = new Node();
    const input = new Input();
    const words = elements.get("channel-register-i18n")!;
    const error = elements.get("channel-register-error")!;
    const submit = async () => {
      form.listeners.get("submit")!({ preventDefault: () => {} });
      await Bun.sleep(5);
    };

    box.hidden = true;
    elements.set("channel-register-stepup", box);
    elements.set("channel-register-stepup-code", input);
    words.dataset = { stepUpPrompt: "enter a code", codeInvalid: "bad code" };

    refusals.length = 0;
    refusals.push("STEP_UP_REQUIRED");
    const first = sent.length;

    await submit();

    expect(box.hidden).toBe(false);
    expect(input.focused).toBe(1);
    expect(error.textContent).toBe("enter a code");

    const key = sent[first]!.headers["Idempotency-Key"];

    // No code typed: nothing is sent.
    await submit();
    expect(sent.length).toBe(first + 1);

    input.value = "000000";
    refusals.push("MFA_INVALID_CODE");
    await submit();

    expect(sent.slice(first + 1).map((r) => r.url)).toEqual([
      "/api/v1/auth/mfa/step-up"
    ]);
    expect(input.value).toBe("");
    expect(input.attributes.get("aria-invalid")).toBe("true");
    expect(error.textContent).toBe("bad code");
    expect(box.hidden).toBe(false);

    const at = sent.length;

    input.value = "123456";
    await submit();

    expect(sent.slice(at).map((r) => r.url)).toEqual([
      "/api/v1/auth/mfa/step-up",
      "/api/v1/channel-accounts/accounts"
    ]);
    expect(sent.at(-1)!.headers["Idempotency-Key"]).toBe(key);
    expect(input.value).toBe("");
  });
});

describe("announceConnectResult", () => {
  test("focuses the notice and takes ?connect= off the address", () => {
    const notice = new Node();

    elements.set("channel-connect-result", notice);
    announceConnectResult();

    expect(notice.focused).toBe(1);
    expect(replaced).toEqual(["/admin/channel-accounts?q=a#x"]);
  });

  test("does nothing without a notice", () => {
    elements.delete("channel-connect-result");
    announceConnectResult();

    expect(replaced.length).toBe(1);
  });
});
