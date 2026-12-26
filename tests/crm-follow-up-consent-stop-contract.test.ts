/**
 * The contract of the consent producer of the automatic follow-up stop (Issue
 * #1485 O2, ADR-0187 slice S3), pinned from source (no database). The behaviour
 * is proved in `integration/crm-follow-up-consent-stop.integration`.
 *
 * What a source test pins that a behavioural one cannot: that the producer is
 * a sweep and never a subscription (a subscription to the consent envelope is
 * forbidden), that it runs BEFORE the notices of its pass, that no clock orders
 * it, that sql/971 widens exactly the two consent kinds, and that the kind
 * mapping names the two block methods.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { crmFollowUpModule } from "../src/modules/crm-follow-up/module";
import {
  CONSENT_CHANGED_EVENT,
  CONSENT_SWEEP_BATCH,
  CONTACT_STOP_KINDS,
  SENDER_BLOCKED_METHODS
} from "../src/modules/crm-follow-up/domain/crm-follow-up-constants";
import { CAPABILITY_CONTRACT_VERSIONS } from "../src/modules/_shared/capability-contract-versions";
import { stopKindForConsentMethod } from "../src/modules/crm-follow-up/application/consent-withdrawal-sweep";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("the consent producer is a sweep, not a subscription (ADR-0187 S3)", () => {
  test("no consumer of crm_follow_up subscribes to the consent envelope", () => {
    for (const consumer of crmFollowUpModule.domainEventConsumers ?? []) {
      expect([...consumer.eventTypes]).not.toContain(CONSENT_CHANGED_EVENT);
    }
  });

  test("the sweep runs BEFORE the escalation and the notices of its pass", () => {
    const text = read(
      "src/modules/crm-follow-up/application/follow-up-dispatch.ts"
    );
    const pass = text.slice(
      text.indexOf("export async function runFollowUpDispatchPass")
    );

    expect(pass.indexOf("sweepConsentWithdrawals(")).toBeGreaterThan(0);
    expect(pass.indexOf("sweepConsentWithdrawals(")).toBeLessThan(
      pass.indexOf("escalateDueTasks(")
    );
    expect(pass.indexOf("sweepConsentWithdrawals(")).toBeLessThan(
      pass.indexOf("dispatchDueNotices(")
    );
  });

  test("it reads the consent envelope from the log, bound to its producer and its aggregate, opt_out only, through the one port", () => {
    const text = read(
      "src/modules/crm-follow-up/application/consent-withdrawal-sweep.ts"
    );

    expect(text).toContain(
      "e.producer_module = ${CONSENT_CHANGED_PRODUCER_MODULE}"
    );
    expect(text).toContain("e.payload->>'action' = 'opt_out'");
    expect(text).toContain(
      "lower(e.payload->>'contactRef') = e.aggregate_id::text"
    );
    expect(text).toContain(
      "lower(e.payload->>'channelAccountId') = l.channel_account_id::text"
    );
    // The links come from crm_leads' port: no lead or link table is named here.
    expect(text).toContain("listActiveContactLinks(");
    expect(text).not.toMatch(
      /awcms_crm_(?:leads|pipelines)|awcms_contact_link_evidence/
    );
    expect(text).toContain("awcms_crm_follow_up_reply_precedes_cadence(");
    expect(text).toContain("tx.savepoint(");
    expect(text).toContain("recordContactStop(");
    // No clock orders anything, and nothing is written except through the port.
    expect(text).not.toMatch(/Date\.now|new Date\(\)|now\(\)/);
    expect(text).not.toMatch(/INSERT INTO|UPDATE awcms_/);
  });

  test("the hold in force is the body of sql/972 with ONE change: it asks every registered ledger", () => {
    const NAME = "awcms_crm_follow_up_contact_opted_out(";
    const HOLD_DEFINITION =
      /FUNCTION\s+(?:public\.)?awcms_crm_follow_up_contact_opted_out\s*\(\s*p_/i;
    const definers = readdirSync(path.join(ROOT, "sql"))
      .filter((file) => file.endsWith(".sql"))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
      .filter((file) => HOLD_DEFINITION.test(read(`sql/${file}`)));
    const body = (file: string) => {
      const text = read(`sql/${file}`);
      const from = text.indexOf(`CREATE OR REPLACE FUNCTION ${NAME}`);

      return text.slice(from, text.indexOf("$function$;", from));
    };

    // A later migration that defines it again must be read against this test.
    expect(definers).toEqual([
      "972_awcms_crm_follow_up_consent_hold.sql",
      "1020_awcms_crm_follow_up_consent_ledgers.sql"
    ]);
    expect(body(definers[1]!)).toBe(
      body(definers[0]!).replace(
        "AND awcms_telegram_engagement_contact_opted_out(",
        "AND awcms_crm_follow_up_any_ledger_opted_out("
      )
    );
    expect(body(definers[1]!)).toContain("ev.revoked_at IS NULL");
    expect(body(definers[1]!)).toContain("_any_ledger_opted_out(");
  });

  test('what "active" means lives in ONE place: crm_leads\' directory serves both the per-contact lookup and the page of links', () => {
    const directory = read(
      "src/modules/crm-leads/application/contact-link-evidence-directory.ts"
    );
    const page = directory.slice(
      directory.indexOf("export async function listActiveContactLinks")
    );

    for (const predicate of [
      "e.revoked_at IS NULL",
      "e.erased_at IS NULL",
      "l.status = 'open'",
      "l.deleted_at IS NULL"
    ]) {
      expect(directory.split(predicate).length - 1).toBeGreaterThanOrEqual(2);
      expect(page).toContain(predicate);
    }

    expect(CAPABILITY_CONTRACT_VERSIONS.crm_lead).toBe("1.5.0");
    expect(CAPABILITY_CONTRACT_VERSIONS.crm_follow_up_stop).toBe("1.2.0");
  });

  test("the kinds and the block methods", () => {
    expect([...CONTACT_STOP_KINDS]).toEqual([
      "reply_received",
      "consent_withdrawn",
      "sender_blocked"
    ]);
    expect([...SENDER_BLOCKED_METHODS]).toEqual([
      "bot_blocked",
      "provider_forbidden"
    ]);
    expect(stopKindForConsentMethod("bot_blocked")).toBe("sender_blocked");
    expect(stopKindForConsentMethod("provider_forbidden")).toBe(
      "sender_blocked"
    );

    for (const method of [
      "stop_command",
      "withdraw_button",
      "operator_withdrawal",
      null
    ]) {
      expect(stopKindForConsentMethod(method)).toBe("consent_withdrawn");
    }

    expect(CONSENT_SWEEP_BATCH).toBe(50);
  });
});

describe("sql/971 pins", () => {
  const sql = read("sql/971_awcms_crm_follow_up_consent_stop.sql");

  test("it widens the inbound_event branch by exactly the two consent kinds and keeps every other requirement", () => {
    expect(sql).toMatch(
      /source = 'inbound_event' AND source_event_id IS NOT NULL\s+AND recorded_by IS NULL\s+AND source_event_sequence IS NOT NULL AND source_event_sequence > 0\s+AND kind IN \('reply_received', 'consent_withdrawn', 'sender_blocked'\)/
    );
    expect(sql).toMatch(
      /source = 'lead_event'[\s\S]*source_event_sequence IS NULL[\s\S]*kind IN \('converted', 'lost', 'merged'\)[\s\S]*source = 'staff'[\s\S]*source_event_sequence IS NULL/
    );
  });

  test("it changes nothing but the CHECK: no column, index, function, trigger or grant", () => {
    const code = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(code).not.toMatch(
      /CREATE\s+(OR REPLACE\s+)?(FUNCTION|TRIGGER|INDEX|UNIQUE INDEX)|GRANT |ADD COLUMN|DROP INDEX/i
    );
  });
});

describe("the sweep cannot be forgotten by the job's wiring (audit of #1904, MEDIUM-1)", () => {
  const dispatch = read(
    "src/modules/crm-follow-up/application/follow-up-dispatch.ts"
  );

  test("the pass, the job and the dry-run count take the sweep's dependencies as a REQUIRED parameter", () => {
    expect(dispatch).not.toMatch(/contactStop\?:/);
    expect(
      [...dispatch.matchAll(/contactStop: ConsentSweepDeps/g)].length
    ).toBeGreaterThanOrEqual(3);
    expect(dispatch).not.toMatch(/if \(contactStop\)/);
  });

  test("the scheduled job builds its dependencies from the composition and passes both", () => {
    const script = read("scripts/crm-follow-up-dispatch.ts");
    const composition = read(
      "scripts/lib/crm-follow-up-dispatch-composition.ts"
    );

    expect(script).toContain("createCrmFollowUpDispatchComposition()");
    expect(script).toMatch(
      /runCrmFollowUpDispatch\(\s*sql,\s*ctx,\s*composition\.port,\s*composition\.contactStop\s*\)/
    );
    expect(composition).toContain(
      "contactStop: { leadPort: createCrmLeadPortAdapter() }"
    );
  });
});

describe("sql/972 pins (the consent state decides, read from the LEDGER)", () => {
  const sql = read("sql/972_awcms_crm_follow_up_consent_hold.sql");
  const code = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");

  test("the port reads the LEDGER (latest row of each purpose by evidence_seq, any purpose) and never the event log", () => {
    expect(code).toContain("FROM awcms_telegram_engagement_consents c");
    expect(code).toContain("SELECT DISTINCT ON (c.purpose) c.action");
    expect(code).toContain("ORDER BY c.purpose, c.evidence_seq DESC");
    expect(code).toContain(
      "COALESCE(bool_or(latest.action = 'opt_out'), false)"
    );
    expect(code).toContain("k.account_id = p_account_id");
    // The hold must not read the event log.
    expect(code).not.toMatch(/awcms_domain_events/);
  });

  test("crm_follow_up asks the port through ONE function, the predicate calls it only for consent stops from an inbound event, and the insert guard refuses a held lead", () => {
    expect(code).toContain("ev.revoked_at IS NULL");
    expect(code).toContain("awcms_telegram_engagement_contact_opted_out(");
    expect(code).toMatch(
      /s\.source <> 'inbound_event'\s+OR s\.kind NOT IN \('consent_withdrawn', 'sender_blocked'\)\s+OR awcms_crm_follow_up_contact_opted_out\(p_tenant_id, p_lead_id\)/
    );
    expect(code).toContain("CRM_FOLLOW_UP_CONSENT_HOLD");
  });

  test("the port is a narrow definer: dedicated NOLOGIN owner, pinned search path, STABLE, EXECUTE for the app and the worker only, five and three column grants, no write", () => {
    expect(code).toMatch(
      /CREATE ROLE awcms_telegram_consent_state_reader\s+NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE/
    );
    expect(code).toContain(
      "GRANT SELECT (tenant_id, contact_id, purpose, action, evidence_seq)"
    );
    expect(code).toContain("GRANT SELECT (tenant_id, id, account_id)");
    expect(code).toMatch(
      /RETURNS boolean\s+LANGUAGE plpgsql\s+STABLE\s+SECURITY DEFINER\s+SET search_path = public, pg_temp/
    );
    expect(code).toMatch(/OWNER TO awcms_telegram_consent_state_reader/);
    expect(code).toMatch(
      /GRANT EXECUTE ON FUNCTION awcms_telegram_engagement_contact_opted_out\(uuid, uuid, text\)\s+TO awcms_app, awcms_worker/
    );
    expect(code).not.toMatch(
      /\b(INSERT INTO|UPDATE awcms_|DELETE FROM|TRUNCATE)\b/
    );
  });

  test("the creation guard, the dispatch re-check and the simulation ask the same crm_follow_up function", () => {
    const engine = read("src/modules/crm-follow-up/application/task-engine.ts");

    expect(engine).toContain("awcms_crm_follow_up_contact_opted_out(");
    expect(engine).toContain("contactConsentHolds(tx, tenantId, facts.leadId)");
    expect(
      read("src/modules/crm-follow-up/application/simulation.ts")
    ).toContain("contactConsentHolds(");
    expect(
      read("src/modules/crm-follow-up/application/follow-up-dispatch.ts")
    ).toContain("contactConsentHolds(tx, tenantId, task.lead_id)");
  });
});

describe("the consent_state port (audit of #1904, MEDIUM-A)", () => {
  test("a neutral port imports nothing, is provided by telegram_engagement and consumed (optionally) by crm_follow_up, and is versioned", () => {
    const port = read("src/modules/_shared/ports/consent-state-port.ts")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    expect(port).not.toMatch(/^\s*import\s/m);
    expect(CAPABILITY_CONTRACT_VERSIONS.consent_state).toBe("1.0.0");
    // telegram_engagement may provide other capabilities too (e.g.
    // telegram_bot_source, #1674); consent_state must be one of them.
    expect(read("src/modules/telegram-engagement/module.ts")).toMatch(
      /provides: \[[^\]]*"consent_state"[^\]]*\]/
    );
    expect(read("src/modules/crm-follow-up/module.ts")).toMatch(
      /capability: "consent_state",\s+providedBy: "telegram_engagement",\s+optional: true/
    );
  });

  test("the sweep keeps a candidate only while the ledger says opted out now", () => {
    expect(
      read("src/modules/crm-follow-up/application/consent-withdrawal-sweep.ts")
    ).toContain(
      "awcms_telegram_engagement_contact_opted_out(\n            e.tenant_id, l.channel_account_id, e.aggregate_id::text)"
    );
  });
});
