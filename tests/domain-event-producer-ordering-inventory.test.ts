import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Tripwire for the producer ordering precondition (#1976,
 * docs/awcms/module-collaboration-guarantees-specification.md section 2a).
 *
 * `event_sequence` is assigned at INSERT and visible at commit, so two
 * transactions appending for one `order_key` can commit out of sequence.
 * A producer that can do that must serialise on the aggregate before it calls
 * `appendDomainEvent`. This test pins the inventory of call sites and their
 * serialisation status: a new call site, a changed call count, a lock that
 * disappears from an `L` file, or a spec table that drifts from this list is
 * a review point, not a silent change. It reads source text only.
 *
 * Codes: L lock in the same file; C lock held by a named caller; W aggregate
 * write earlier in the same transaction; N new aggregate (or one-off id);
 * U not traced to a lock (an open item; it may only shrink).
 */
type Code = "L" | "C" | "W" | "N" | "U";

type Producer = { file: string; calls: number; codes: Code[] };

const INVENTORY: Producer[] = [
  {
    file: "procurement/application/procurement-posting.ts",
    calls: 1,
    codes: ["L"]
  },
  { file: "crm-leads/application/lead-events.ts", calls: 1, codes: ["C"] },
  {
    file: "comments/application/reply-notifications.ts",
    calls: 1,
    codes: ["W"]
  },
  { file: "inventory/application/inventory-ledger.ts", calls: 2, codes: ["L"] },
  {
    file: "tax/application/tax-event-publisher.ts",
    calls: 2,
    codes: ["C", "N"]
  },
  {
    file: "workflow-approval/application/workflow-recovery.ts",
    calls: 1,
    codes: ["L"]
  },
  {
    file: "workflow-approval/application/workflow-escalation.ts",
    calls: 1,
    codes: ["W"]
  },
  {
    file: "workflow-approval/application/workflow-delegation-directory.ts",
    calls: 2,
    codes: ["W"]
  },
  {
    file: "telegram-engagement/application/webhook-ingest.ts",
    calls: 1,
    codes: ["W"]
  },
  {
    file: "telegram-engagement/application/contact-directory.ts",
    calls: 1,
    codes: ["L"]
  },
  { file: "booking/application/booking-event-emit.ts", calls: 1, codes: ["C"] },
  {
    file: "social-publishing/application/social-publishing-event-emit.ts",
    calls: 4,
    codes: ["C", "N", "U"]
  },
  {
    file: "website-engagement/application/submission-directory.ts",
    calls: 1,
    codes: ["W"]
  },
  {
    file: "website-engagement/application/website-submission-withdrawal-port-adapter.ts",
    calls: 1,
    codes: ["W"]
  },
  {
    file: "whatsapp-delivery/application/whatsapp-event-emit.ts",
    calls: 3,
    codes: ["N", "U"]
  },
  {
    file: "whatsapp-delivery/application/whatsapp-meta-directory.ts",
    calls: 1,
    codes: ["L"]
  },
  {
    file: "website-engagement/application/submission-intake.ts",
    calls: 1,
    codes: ["L"]
  },
  {
    file: "omnichannel-inbox/application/contact-replied-emitter.ts",
    calls: 1,
    codes: ["W"]
  },
  {
    file: "hr-commission/application/hr-commission-accrual-ledger.ts",
    calls: 1,
    codes: ["L"]
  },
  {
    file: "workflow-approval/application/workflow-instance-decision.ts",
    calls: 2,
    codes: ["L"]
  },
  {
    file: "workflow-approval/application/workflow-instance.ts",
    calls: 2,
    codes: ["N"]
  }
];

const MODULES_DIR = join(import.meta.dir, "..", "src", "modules");
const SPEC = join(
  import.meta.dir,
  "..",
  "docs",
  "awcms",
  "module-collaboration-guarantees-specification.md"
);
const RUNTIME_PRODUCER =
  "domain-event-runtime/application/append-domain-event.ts";
const LOCK_PATTERN =
  /FOR UPDATE|FOR SHARE|FOR NO KEY UPDATE|pg_advisory_xact_lock|pg_advisory_lock/;
const MAX_UNTRACED_FILES = 2;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function countCalls(source: string): number {
  return source.split("appendDomainEvent(").length - 1;
}

const found = new Map<string, number>();
for (const full of walk(MODULES_DIR)) {
  const rel = relative(MODULES_DIR, full);
  const calls = countCalls(readFileSync(full, "utf8"));
  if (calls > 0 && rel !== RUNTIME_PRODUCER) {
    found.set(rel, calls);
  }
}

describe("domain event producer ordering inventory (#1976)", () => {
  test("every file calling appendDomainEvent is inventoried, and no entry is stale", () => {
    const registered = INVENTORY.map((p) => p.file).sort();
    expect([...found.keys()].sort()).toEqual(registered);
  });

  test("the number of call sites per file matches the inventory", () => {
    for (const p of INVENTORY) {
      expect({ file: p.file, calls: found.get(p.file) }).toEqual({
        file: p.file,
        calls: p.calls
      });
    }
  });

  test("files coded L still contain a lock statement", () => {
    for (const p of INVENTORY.filter((e) => e.codes.includes("L"))) {
      const source = readFileSync(join(MODULES_DIR, p.file), "utf8");
      expect({ file: p.file, locks: LOCK_PATTERN.test(source) }).toEqual({
        file: p.file,
        locks: true
      });
    }
  });

  test("every entry carries at least one valid code, and untraced files only shrink", () => {
    for (const p of INVENTORY) {
      expect(p.codes.length).toBeGreaterThan(0);
    }
    const untraced = INVENTORY.filter((p) => p.codes.includes("U"));
    expect(untraced.length).toBeLessThanOrEqual(MAX_UNTRACED_FILES);
  });

  test("the specification table lists each file with the same call count and codes", () => {
    const spec = readFileSync(SPEC, "utf8");
    for (const p of INVENTORY) {
      const row = spec
        .split("\n")
        .find((line) => line.startsWith(`| \`src/modules/${p.file}\``));
      expect({ file: p.file, row: row !== undefined }).toEqual({
        file: p.file,
        row: true
      });
      const cells = row!.split("|").map((c) => c.trim());
      expect({ file: p.file, calls: cells[2], codes: cells[3] }).toEqual({
        file: p.file,
        calls: String(p.calls),
        codes: p.codes.join(", ")
      });
    }
  });
});
