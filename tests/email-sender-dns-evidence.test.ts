/**
 * Advisory SPF/DKIM/DMARC evidence of a tenant sender's domain (Issue #1479,
 * ADR-0151 Q9, owner decision K19.2). Pure classification plus the one
 * structural promise the owner decision makes: DNS egress is made from the jobs
 * container only, so the resolver adapter is reachable from the verify job and
 * from nothing in the request path.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  classifyDkimSelector,
  classifyDmarc,
  classifySpf,
  evidenceLearntNothing,
  foldDkim,
  isEmailSenderDnsEvidenceEnabled,
  resolveEmailSenderDkimSelectors,
  senderDomainOf,
  type TxtLookup
} from "../src/modules/email/domain/email-sender-dns";
import {
  classifyDnsFailure,
  createEmailSenderTxtResolver
} from "../src/modules/email/infrastructure/email-sender-dns-resolver";

const records = (...texts: string[]): TxtLookup => ({
  outcome: "records",
  records: texts.map((text) => [text])
});
const ABSENT: TxtLookup = { outcome: "absent" };
const UNAVAILABLE: TxtLookup = { outcome: "unavailable" };

describe("senderDomainOf", () => {
  test("lower-cases the domain of an address and refuses what cannot be checked", () => {
    expect(senderDomainOf("News@Brand-A.Example")).toBe("brand-a.example");
    expect(senderDomainOf("a@localhost")).toBeNull();
    expect(senderDomainOf("a@[127.0.0.1]")).toBeNull();
    expect(senderDomainOf("no-at-sign.example")).toBeNull();
    expect(senderDomainOf("a@bad_domain.example")).toBeNull();
    expect(senderDomainOf(`a@${"x".repeat(250)}.example`)).toBeNull();
  });
});

describe("SPF", () => {
  test("present, absent, invalid", () => {
    expect(classifySpf(records("v=spf1 include:_spf.example ~all"))).toBe(
      "present"
    );
    expect(classifySpf(records("google-site-verification=abc"))).toBe("absent");
    expect(classifySpf(ABSENT)).toBe("absent");
    expect(classifySpf(records("v=spf1 -all", "v=spf1 +all"))).toBe("invalid");
    expect(classifySpf(records("v=spf1 ??? !!!"))).toBe("invalid");
  });

  test("a resolver that could not tell is unavailable, never absent", () => {
    expect(classifySpf(UNAVAILABLE)).toBe("unavailable");
  });

  test("a record split into chunks is joined", () => {
    expect(
      classifySpf({
        outcome: "records",
        records: [["v=spf1 include:a", ".example -all"]]
      })
    ).toBe("present");
  });
});

describe("DMARC", () => {
  test("reads the policy tag only, from a closed set", () => {
    expect(
      classifyDmarc(records("v=DMARC1; p=reject; rua=mailto:x@y.example"))
    ).toEqual({
      state: "present",
      policy: "reject"
    });
    expect(classifyDmarc(records("v=DMARC1; p=none"))).toEqual({
      state: "present",
      policy: "none"
    });
    expect(classifyDmarc(records("v=DMARC1; p=BOGUS"))).toEqual({
      state: "invalid",
      policy: null
    });
    expect(classifyDmarc(records("v=DMARC1; rua=mailto:x@y.example"))).toEqual({
      state: "invalid",
      policy: null
    });
    expect(
      classifyDmarc(records("v=DMARC1; p=none", "v=DMARC1; p=reject"))
    ).toEqual({
      state: "invalid",
      policy: null
    });
    expect(classifyDmarc(ABSENT)).toEqual({ state: "absent", policy: null });
    expect(classifyDmarc(UNAVAILABLE)).toEqual({
      state: "unavailable",
      policy: null
    });
  });
});

describe("DKIM", () => {
  test("a selector is present only with a non-empty public key", () => {
    expect(
      classifyDkimSelector(
        records("v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GN")
      )
    ).toBe("present");
    expect(classifyDkimSelector(records("v=DKIM1; k=rsa; p="))).toBe("invalid");
    expect(classifyDkimSelector(records("v=DKIM1; k=rsa"))).toBe("absent");
    expect(classifyDkimSelector(UNAVAILABLE)).toBe("unavailable");
  });

  test("a tenant-controlled record full of whitespace is classified in linear time (ReDoS)", () => {
    const hostile = `v=DKIM1; p=${" ".repeat(100_000)}!`;
    const longKey = `v=DKIM1; p=${"A".repeat(100_000)}`;
    const started = performance.now();

    expect(classifyDkimSelector(records(hostile))).toBe("invalid");
    expect(classifyDkimSelector(records(longKey))).toBe("invalid");
    expect(
      classifyDkimSelector(
        records(`v=DKIM1; p=${"A ".repeat(1500)}`.slice(0, 4000))
      )
    ).toBe("present");
    expect(classifySpf(records(`v=spf1 ${"a ".repeat(100_000)}`))).toBe(
      "invalid"
    );
    expect(
      classifyDmarc(records(`v=DMARC1; p=${" ".repeat(100_000)}`))
    ).toEqual({ state: "invalid", policy: null });
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("a key may carry whitespace between its characters and trailing tags", () => {
    expect(
      classifyDkimSelector(records("v=DKIM1; p = MIGfMA0G CSqGSIb3 ; t=y"))
    ).toBe("present");
    expect(classifyDkimSelector(records("v=DKIM1; p=abc"))).toBe("invalid");
  });

  test("folding: any key wins, an unreachable lookup beats a miss, no selector is not_checked", () => {
    expect(foldDkim([])).toBe("not_checked");
    expect(foldDkim(["absent", "present"])).toBe("present");
    expect(foldDkim(["absent", "unavailable"])).toBe("unavailable");
    expect(foldDkim(["absent", "invalid"])).toBe("invalid");
    expect(foldDkim(["absent", "absent"])).toBe("absent");
  });

  test("selectors come from a bounded, validated list", () => {
    expect(
      resolveEmailSenderDkimSelectors({
        EMAIL_SENDER_DKIM_SELECTORS: " S1 ,s2,bad selector,s1,a,b,c,d,e,f"
      } as NodeJS.ProcessEnv)
    ).toEqual(["s1", "s2", "a", "b", "c"]);
    expect(resolveEmailSenderDkimSelectors({} as NodeJS.ProcessEnv)).toEqual(
      []
    );
  });
});

describe("evidenceLearntNothing", () => {
  test("an all-unavailable pass writes nothing; one learnt fact is worth writing", () => {
    const base = { domain: "x.example", dmarcPolicy: null } as const;

    expect(
      evidenceLearntNothing({
        ...base,
        spf: "unavailable",
        dkim: "not_checked",
        dmarc: "unavailable"
      })
    ).toBe(true);
    expect(
      evidenceLearntNothing({
        ...base,
        spf: "absent",
        dkim: "not_checked",
        dmarc: "unavailable"
      })
    ).toBe(false);
  });
});

describe("switch", () => {
  test("ON unless exactly the word false", () => {
    expect(isEmailSenderDnsEvidenceEnabled({} as NodeJS.ProcessEnv)).toBe(true);
    expect(
      isEmailSenderDnsEvidenceEnabled({
        EMAIL_SENDER_DNS_EVIDENCE_ENABLED: "false"
      } as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(
      isEmailSenderDnsEvidenceEnabled({
        EMAIL_SENDER_DNS_EVIDENCE_ENABLED: "0"
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });
});

describe("resolver adapter", () => {
  test("name-level absence is absent; every other failure is unavailable", () => {
    expect(classifyDnsFailure({ code: "ENOTFOUND" })).toEqual({
      outcome: "absent"
    });
    expect(classifyDnsFailure({ code: "ENODATA" })).toEqual({
      outcome: "absent"
    });
    expect(classifyDnsFailure({ code: "ESERVFAIL" })).toEqual({
      outcome: "unavailable"
    });
    expect(classifyDnsFailure({ code: "ETIMEOUT" })).toEqual({
      outcome: "unavailable"
    });
    expect(classifyDnsFailure(new Error("boom"))).toEqual({
      outcome: "unavailable"
    });
  });

  test("a wedged resolver degrades to unavailable within the timeout", async () => {
    const resolve = createEmailSenderTxtResolver({
      lookup: () => new Promise(() => {}),
      timeoutMs: 20
    });

    expect(await resolve("x.example")).toEqual({ outcome: "unavailable" });
  });

  test("a successful lookup returns the records", async () => {
    const resolve = createEmailSenderTxtResolver({
      lookup: async () => [["v=spf1 -all"]]
    });

    expect(await resolve("x.example")).toEqual({
      outcome: "records",
      records: [["v=spf1 -all"]]
    });
  });
});

describe("DNS egress is the jobs container's only (K19.2)", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const full = path.join(dir, entry);

      if (statSync(full).isDirectory()) return sources(full);

      return /\.(ts|astro)$/.test(entry) ? [full] : [];
    });
  }

  test("only scripts/email-senders-verify.ts (and tests) import the resolver adapter", () => {
    const importers = [...sources("src"), ...sources("scripts")].filter(
      (file) =>
        /email-sender-dns-resolver/.test(readFileSync(file, "utf8")) &&
        !file.endsWith("email-sender-dns-resolver.ts")
    );

    expect(importers).toEqual([
      path.join("scripts", "email-senders-verify.ts")
    ]);
  });

  test("the evidence is never read by the dispatcher or the health writer", () => {
    for (const file of [
      "src/modules/channel-accounts/application/account-directory.ts",
      ...sources("src/modules/email/application").filter((f) =>
        /email-(dispatch|send-|sender-routing|sender-policy)/.test(f)
      )
    ]) {
      expect(readFileSync(file, "utf8"), file).not.toContain(
        "awcms_email_sender_dns_evidence"
      );
    }
  });
});
