/**
 * The theme toggle's script runs at import time, in the same bundle as the
 * admin shell's other scripts (Issue #1780). When `localStorage` throws on
 * access (a private window, blocked site data), an unguarded read made the
 * module fail to evaluate, and with it every script imported after it: the
 * sidebar tools never appeared, and neither did the sign-out handler. This
 * pins that a blocked store costs only the memory.
 */
import { afterEach, describe, expect, test } from "bun:test";

type Listener = () => void;

const globals = globalThis as Record<string, unknown>;
const saved = {
  document: globals.document,
  window: globals.window,
  localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage")
};

function stubBrowser(options: { blocked: boolean }) {
  const listeners: Record<string, Listener[]> = {};
  const dataset: Record<string, string> = {};
  const button = {
    dataset,
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: (type: string, listener: Listener) => {
      (listeners[type] ??= []).push(listener);
    }
  };
  const attributes: Record<string, string> = {};
  globals.document = {
    getElementById: (id: string) => (id === "theme-toggle" ? button : null),
    documentElement: {
      setAttribute: (name: string, value: string) => {
        attributes[name] = value;
      }
    }
  };
  globals.window = {
    matchMedia: () => ({ matches: false, addEventListener: () => {} })
  };

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      if (options.blocked) {
        throw new Error("SecurityError: storage is blocked");
      }

      return { getItem: () => null, setItem: () => {} };
    }
  });

  return { listeners, dataset, attributes };
}

afterEach(() => {
  globals.document = saved.document;
  globals.window = saved.window;

  if (saved.localStorage) {
    Object.defineProperty(globalThis, "localStorage", saved.localStorage);
  } else {
    delete globals.localStorage;
  }
});

describe("theme toggle with blocked storage", () => {
  test("importing it does not throw, and the toggle still changes the theme", async () => {
    const stub = stubBrowser({ blocked: true });

    // A query string makes this a fresh evaluation of the module.
    const specifier = "../src/lib/ui/theme-toggle-client.ts?blocked-storage";
    await import(specifier);

    expect(stub.dataset.mode).toBe("system");

    for (const listener of stub.listeners.click ?? []) {
      listener();
    }

    expect(stub.dataset.mode).toBe("light");
    expect(stub.attributes["data-theme"]).toBe("light");
  });
});
