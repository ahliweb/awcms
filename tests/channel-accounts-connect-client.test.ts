/**
 * The browser half of the Connect button (`mountConnect`), over a minimal DOM:
 * what is sent to the start endpoint, how a chosen office is split, and that
 * only an `https` authorization address is followed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { mountConnect } from "../src/lib/ui/channel-accounts-write-client";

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
  addEventListener(): void {}
  closest(): Node {
    return this;
  }
}
class Select extends Node {}
class Button extends Node {}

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
  "fetch"
];
const saved = new Map(NAMES.map((name) => [name, globals[name]]));

const elements = new Map<string, Node>();
const assigned: string[] = [];
const sent: { url: string; body: unknown }[] = [];
let answer: unknown = null;
let click: (event: { target: Node }) => void = () => {};

beforeAll(() => {
  globals.Element = Node;
  globals.HTMLElement = Node;
  globals.HTMLButtonElement = Button;
  globals.HTMLSelectElement = Select;
  globals.HTMLInputElement = class extends Node {};
  globals.HTMLTextAreaElement = class extends Node {};
  globals.HTMLFormElement = class extends Node {};
  globals.document = {
    documentElement: new Node(),
    getElementById: (id: string) => elements.get(id) ?? null,
    addEventListener: (type: string, listener: typeof click) => {
      if (type === "click") click = listener;
    }
  };
  globals.window = {
    addEventListener: () => {},
    location: { assign: (url: string) => assigned.push(url) }
  };
  globals.fetch = async (url: string, init: { body: string }) => {
    sent.push({ url, body: JSON.parse(init.body) });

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
});

afterAll(() => {
  for (const [name, value] of saved) globals[name] = value;
});

async function press(dataset: Record<string, string>): Promise<Button> {
  const button = new Button();

  button.dataset = dataset;
  click({ target: button });
  await Bun.sleep(5);

  return button;
}

describe("mountConnect", () => {
  test("sends the publishing purpose and the scopes, then follows https", async () => {
    answer = "https://provider.test/authorize";
    await press({ provider: "instagram", scopes: "a b" });

    expect(sent.at(-1)).toEqual({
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
