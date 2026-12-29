/**
 * `modules:table-writes:check` — ADR-0013 §6, "no shared-table write".
 *
 * ## Injecting the violation, not just asserting green
 *
 * Every case below feeds `findSharedTableWrites` input it must reject, and the
 * central one reinstates the REAL defect this gate was written for rather than
 * an invented one: `identity_access` writing `awcms_profiles`, which is what
 * two separate files did (JIT provisioning #185 and self-registration approval
 * #276) until they were routed through `profile_identity`. A gate that has only
 * ever been observed passing has not been observed at all.
 *
 * The last test runs the gate against the real repository, so this file is also
 * the drift detector: a new hand-written INSERT into another module's table
 * fails here on the PR that introduces it.
 */
import { describe, expect, test } from "bun:test";

import { existsSync } from "node:fs";

import {
  DOCUMENTED_EXCEPTIONS,
  type DocumentedException,
  collectTableWrites,
  findSharedTableWrites,
  findToolingExceptionProblems,
  ownerOfFile,
  stripComments
} from "../scripts/table-write-ownership-check";
import { collectClaims } from "../scripts/validate-module-routes";
import { listModules } from "../src/modules";

describe("findSharedTableWrites", () => {
  test("flags the defect this gate exists for: identity_access writing awcms_profiles", () => {
    const shared = findSharedTableWrites([
      {
        table: "awcms_profiles",
        owner: "profile_identity",
        file: "src/modules/profile-identity/application/party-directory.ts"
      },
      {
        table: "awcms_profiles",
        owner: "identity_access",
        file: "src/modules/identity-access/application/self-registration.ts"
      }
    ]);

    expect(shared).toHaveLength(1);
    expect(shared[0]!.table).toBe("awcms_profiles");
    expect(shared[0]!.owners).toEqual(["identity_access", "profile_identity"]);
    // The report has to name the file, or an operator learns only that
    // something somewhere is wrong.
    expect(shared[0]!.writers.map((writer) => writer.file)).toContain(
      "src/modules/identity-access/application/self-registration.ts"
    );
  });

  test("does not flag many writes from a single owner", () => {
    expect(
      findSharedTableWrites([
        { table: "awcms_blog_posts", owner: "blog_content", file: "a.ts" },
        { table: "awcms_blog_posts", owner: "blog_content", file: "b.ts" },
        { table: "awcms_blog_posts", owner: "blog_content", file: "c.ts" }
      ])
    ).toEqual([]);
  });

  test("does not flag the reviewed bootstrap exception", () => {
    expect(
      findSharedTableWrites([
        { table: "awcms_roles", owner: "identity_access", file: "a.ts" },
        { table: "awcms_roles", owner: "tenant_admin", file: "b.ts" }
      ])
    ).toEqual([]);
  });

  test("an exception covers only its own table", () => {
    // `awcms_sessions` is not in the list, so the same pair of owners on a
    // different table is still a finding — an exception must not read as a
    // blanket licence between two modules.
    const shared = findSharedTableWrites([
      { table: "awcms_sessions", owner: "identity_access", file: "a.ts" },
      { table: "awcms_sessions", owner: "tenant_admin", file: "b.ts" }
    ]);

    expect(shared).toHaveLength(1);
    expect(shared[0]!.table).toBe("awcms_sessions");
  });

  test("an exception does not cover an owner it never named", () => {
    // Bootstrap excuses three modules. A FOURTH writer appearing on the same
    // table is new coupling wearing the exception's clothes.
    const shared = findSharedTableWrites([
      { table: "awcms_identities", owner: "tenant_admin", file: "a.ts" },
      { table: "awcms_identities", owner: "identity_access", file: "b.ts" },
      { table: "awcms_identities", owner: "site_search", file: "c.ts" }
    ]);

    expect(shared).toHaveLength(1);
    expect(shared[0]!.owners).toContain("site_search");
  });

  test("every exception carries a reason a reviewer can disagree with", () => {
    for (const entry of DOCUMENTED_EXCEPTIONS) {
      expect(entry.excusedOwner.length).toBeGreaterThan(0);
      expect(entry.reason.length).toBeGreaterThan(80);
    }
  });

  test("an exception forgives ONE writer, it does not open the table to a group", () => {
    // The first version of the exception list named every owner allowed to
    // touch the table. On `awcms_profiles` that meant naming `identity_access`
    // alongside `tenant_admin` and `profile_identity` — which silently
    // re-permitted the exact write this change removed. The first test in this
    // file failed on it, which is why the shape is `excusedOwner` now.
    // Issue #1160 audit M3 adds ONE more forgiven writer: the rolled-back
    // behavioural probe in `scripts/lib/worker-secret-probe.ts`, on exactly the four tables
    // it seeds. Each entry still names a single writer.
    const PROBE_TABLES = [
      "awcms_tenants",
      // #1818 S4: the rolled-back workflow retention probe seeds delegations.
      "awcms_workflow_delegations",
      "awcms_channel_accounts",
      "awcms_channel_provider_connections",
      "awcms_channel_secrets",
      "awcms_channel_account_capabilities",
      // #1686: the rolled-back visitor-session retention-floor probe.
      "awcms_visitor_sessions",
      // #1933: the rolled-back comments-report retention-floor probe.
      "awcms_comments_threads",
      "awcms_comments_comments",
      "awcms_comments_reports",
      // #1819: the rolled-back media-registry retention-floor probe.
      "awcms_site_profile",
      "awcms_blog_settings",
      "awcms_news_media_purge_tombstones",
      // #1485: the rolled-back crm_follow_up retention-floor probe.
      "awcms_crm_follow_up_tasks",
      "awcms_crm_follow_up_task_actions",
      "awcms_crm_follow_up_notifications",
      "awcms_telegram_engagement_endpoints",
      "awcms_telegram_engagement_contacts",
      // #1268: the telegram probe's refused forged-opt-in attempt.
      "awcms_telegram_engagement_consents",
      // #1161 M-3 of the PR #1272 audit: the rolled-back retention-floor probe;
      // #1143: the worker purge-floor probe (subscriptions seeded by both).
      "awcms_channel_webhook_subscriptions",
      // #2358 (sql/1110): the token-role probe seeds one unclaimed authorization.
      "awcms_channel_oauth_states",
      "awcms_email_provider_events",
      "awcms_whatsapp_service_windows",
      "awcms_whatsapp_webhook_receipts",
      // Issue #2359 (sql/1070): the rolled-back purge probe seeds one request.
      "awcms_whatsapp_media_requests",
      // #1298 LOW-1: the same probe seeds queue rows for the DELETE floor.
      "awcms_whatsapp_messages",
      // #1146: the social dispatch write-boundary probe.
      "awcms_social_publications",
      "awcms_social_publish_jobs",
      // The #1145 credential-path review, L1: the same probe's attempt rows.
      "awcms_social_publish_attempts",
      "awcms_channel_account_health",
      "awcms_audit_events",
      "awcms_domain_events",
      "awcms_domain_event_deliveries",
      // #1145 L8 (sql/386): the social source re-check probe.
      "awcms_blog_posts",
      "awcms_news_media_objects",
      // #1215 M-c: the channel-account access-guard probe seeds two people (a
      // profile, an identity and a tenant user each) and their assignments.
      "awcms_channel_account_assignments",
      "awcms_profiles",
      "awcms_identities",
      "awcms_tenant_users",
      // #968: the restore drill's rolled-back refused-write probes, run as
      // `awcms_app` on a restored database.
      "awcms_booking_resources",
      "awcms_hr_attendance_events",
      // Issue #1482: the policy-version probe (scripts/lib/abac-policy-version-readiness.ts).
      "awcms_abac_policies",
      "awcms_abac_policy_versions",
      // Issue #1479: the sender-verify role probe (scripts/lib/email-senders-verify-readiness.ts).
      "awcms_email_sender_dns_evidence",
      // Issue #1608: the passkey challenge purge-floor probe (scripts/lib/passkey-store-readiness.ts).
      "awcms_passkey_challenges",
      // Issue #1833: the rolled-back temporary-credential retention-floor probe.
      "awcms_sessions",
      "awcms_mfa_challenges",
      "awcms_session_handoff_codes",
      "awcms_oidc_auth_requests",
      // Issue #1834: the rolled-back retention-anonymization sweep probe.
      "awcms_access_policies",
      "awcms_roles",
      "awcms_subject_requests",
      // Issue #1843: the rolled-back retained-profile anonymisation probe.
      "awcms_data_lifecycle_legal_holds",
      "awcms_profile_identifiers",
      "awcms_profile_entity_links",
      // Issue #1682: the rolled-back lead retention sweep probe.
      "awcms_contact_link_evidence",
      "awcms_crm_lead_contact_points",
      "awcms_crm_lead_conversions",
      "awcms_crm_lead_extensions",
      "awcms_crm_lead_merges",
      "awcms_crm_lead_milestones",
      "awcms_crm_lead_notes",
      "awcms_crm_lead_transitions",
      "awcms_crm_leads",
      "awcms_crm_pipeline_revisions",
      "awcms_crm_pipeline_stages",
      "awcms_crm_pipelines",
      // Issue #1818: the rolled-back workflow retention probe.
      "awcms_workflow_definitions",
      "awcms_workflow_instances",
      "awcms_workflow_tasks",
      "awcms_workflow_task_assignments",
      "awcms_workflow_decisions",
      "awcms_workflow_join_arrivals",
      "awcms_omes_operation_requests",
      // Issue #1877: the rolled-back follow-up scope-reader probe.
      "awcms_offices",
      "awcms_business_scope_assignments",
      "awcms_role_permissions",
      "awcms_user_groups",
      "awcms_user_group_members",
      // #1674: the rolled-back website-intake probe
      // (`scripts/lib/crm-lead-intake-readiness.ts`), on the intake tables
      // it seeds besides the ones above.
      "awcms_crm_lead_intake_rules",
      "awcms_crm_lead_source_touches",
      "awcms_crm_leads_settings",
      "awcms_engagement_sources",
      "awcms_engagement_submissions",
      // #1674 (sql/945): the rolled-back inbound-message probe seeds Telegram
      // contacts and message receipts of a throwaway tenant.
      "awcms_telegram_engagement_consents",
      "awcms_telegram_engagement_contacts",
      "awcms_telegram_engagement_inbound"
    ];

    for (const entry of DOCUMENTED_EXCEPTIONS) {
      // Tooling exceptions: the rolled-back behavioural probes (#1145 M-1 in
      // `scripts/security-readiness.ts`, #1160 M3 in `scripts/lib/worker-secret-probe.ts`,
      // #1156 M-A/M-B in `scripts/lib/telegram-engagement-dispatch-probe.ts`).
      // Each forgives only the tooling writer, only on the tables it seeds, and
      // only with a reason that says the transaction always rolls back.
      if (entry.excusedOwner === "(scripts tooling)") {
        expect(PROBE_TABLES).toContain(entry.table);
        expect(entry.reason).toMatch(/always rolls/i);
        // Issue #1902: forgiven per FILE, never per table.
        expect(entry.excusedFile, `${entry.table} names its file`).toMatch(
          /^scripts\/.+\.ts$/
        );
        continue;
      }

      expect(entry.excusedOwner).toBe("tenant_admin");
    }
  });
});

describe("scripts/** is scanned (Issue #1268)", () => {
  const TOOLING = "(scripts tooling)";

  test("a file under scripts/lib is attributed to tooling, not to nobody", () => {
    expect(ownerOfFile("scripts/lib/some-probe.ts", new Map(), [])).toBe(
      TOOLING
    );
  });

  test("a planted scripts/lib write to a module-owned table is a finding", () => {
    const shared = findSharedTableWrites([
      {
        table: "awcms_planted_probe_table",
        owner: "some_module",
        file: "src/modules/some-module/application/x.ts"
      },
      {
        table: "awcms_planted_probe_table",
        owner: TOOLING,
        file: "scripts/lib/planted-probe.ts"
      }
    ]);

    expect(shared).toHaveLength(1);
    expect(shared[0]!.owners).toContain(TOOLING);
  });

  test("every real tooling write has a documented exception, and every tooling exception matches a real write", async () => {
    const writes = await collectTableWrites();
    const written = new Set(
      writes
        .filter((write) => write.owner === TOOLING)
        .map((write) => write.table)
    );
    const excused = new Set(
      DOCUMENTED_EXCEPTIONS.filter(
        (entry) => entry.excusedOwner === TOOLING
      ).map((entry) => entry.table)
    );

    // The glob must really reach scripts/lib: the probes live there.
    expect(
      writes.some(
        (write) =>
          write.file === "scripts/lib/worker-secret-probe.ts" &&
          write.owner === TOOLING
      )
    ).toBe(true);

    // A tooling write with no exception: a second writer added under scripts/
    // (also catches a table nobody else writes, which the one-writer rule
    // alone would not flag).
    // Tooling-only tables: no module writes them, so tooling is their owner
    // rather than a second writer. Anything else added here needs the same
    // argument.
    // - `awcms_schema_migrations`: the migration runner's ledger.
    // - `awcms_pgbouncer_verify` (#1286): a scratch table that
    //   `scripts/database-pgbouncer-verify.ts` creates, writes and drops
    //   itself; no migration defines it and no module can see it.
    // - `awcms_passkey_challenges`, `awcms_abac_policy_versions` and
    //   (#1902): only a rolled-back readiness probe writes them literally; no
    //   module does, so tooling owns them and an exception would forgive
    //   nothing (it is reported as `unneeded`). `awcms_profile_entity_links`
    //   left this list in #1678: `profile_identity` writes it now.
    const TOOLING_OWNED = new Set([
      "awcms_schema_migrations",
      "awcms_pgbouncer_verify",
      "awcms_passkey_challenges",
      "awcms_abac_policy_versions",
      // Issue #1818: only the pinned body of the purge function in
      // `scripts/lib/workflow-retention-readiness.ts` spells INSERT INTO it (a
      // string compared with pg_proc.prosrc); no module writes it literally.
      "awcms_workflow_purge_tombstones",
      // Issue #2404: database triggers and one function write it, the readiness
      // check holds their pinned bodies, and `erasures:replay` puts an entry
      // back over the owner connection. No module writes it.
      "awcms_executed_erasures",
      // Issue #2405: functions of sql/1190 and sql/1192 write it; the readiness
      // check holds their pinned bodies. `outbound:release` (Issue #2437) deletes the
      // record of a notice whose mail it cancelled, over the owner connection.
      "awcms_data_lifecycle_erasure_notices"
    ]);

    for (const table of TOOLING_OWNED) {
      expect(
        writes.filter(
          (write) => write.table === table && write.owner !== TOOLING
        )
      ).toEqual([]);
    }

    expect(
      [...written].filter(
        (table) => !excused.has(table) && !TOOLING_OWNED.has(table)
      )
    ).toEqual([]);

    // An exception nothing uses is a paper exception: it would silently
    // excuse a future writer of that table.
    expect([...excused].filter((table) => !written.has(table))).toEqual([]);
  });
});

describe("attribution", () => {
  const directoryToKey = new Map([
    ["identity-access", "identity_access"],
    ["workflow-approval", "workflow"]
  ]);
  const { claims } = collectClaims(listModules());

  test("a module directory resolves through its DESCRIPTOR key, not its name", () => {
    // `src/modules/workflow-approval/` declares `key: "workflow"`. A directory
    // name transformed with `replaceAll("-", "_")` produces a key absent from
    // the registry, and every edge out of it silently resolves to nothing.
    expect(
      ownerOfFile("src/modules/workflow-approval/x.ts", directoryToKey, claims)
    ).toBe("workflow");
  });

  test("a route resolves to the module that claims it, not to nobody", () => {
    // `INSERT INTO awcms_sessions` lives in `src/pages/api/v1/auth/login.ts`.
    // Without route attribution it would read as a second, nameless writer of
    // a table `identity_access` already owns — a false positive on every
    // module that puts SQL in its own route.
    expect(
      ownerOfFile("src/pages/api/v1/auth/login.ts", directoryToKey, claims)
    ).toBe("identity_access");
  });

  test("src/lib is infrastructure and is named as such", () => {
    expect(
      ownerOfFile("src/lib/edge-cache/purge-queue.ts", directoryToKey, claims)
    ).toContain("infrastructure");
  });
});

describe("stripComments", () => {
  test("a file that DOCUMENTS a write is not counted as making one", () => {
    // This is not hypothetical: before it was added, the gate reported itself
    // and `person-profile.ts` as writers of `awcms_profiles`, purely from the
    // prose explaining the rule.
    const source = [
      "/**",
      " * Historically this did `INSERT INTO awcms_profiles` directly.",
      " */",
      "// also see: INSERT INTO awcms_identities",
      "await tx`INSERT INTO awcms_registration_requests (x) VALUES (1)`;"
    ].join("\n");

    const stripped = stripComments(source);

    expect(stripped).not.toContain("awcms_profiles");
    expect(stripped).not.toContain("awcms_identities");
    expect(stripped).toContain("awcms_registration_requests");
  });

  test("keeps a code line that merely contains a URL", () => {
    // Stripping trailing `//` would truncate here and lose the statement —
    // trading a false positive for a false negative, which is the worse trade.
    const line =
      'const u = "https://x/y"; await tx`DELETE FROM awcms_sessions`;';

    expect(stripComments(line)).toContain("awcms_sessions");
  });
});

describe("the real repository", () => {
  test("has exactly one writer per table", async () => {
    const shared = findSharedTableWrites(await collectTableWrites());

    expect(
      shared.map((entry) => `${entry.table}: ${entry.owners.join(" + ")}`)
    ).toEqual([]);
  }, 60000);

  test("identity_access no longer writes profile_identity's table", async () => {
    // The specific regression. `awcms_identities.profile_id` is NOT NULL, so
    // creating an identity structurally needs a profile — which is exactly why
    // the shortcut kept being taken, and why it is worth pinning.
    const writes = await collectTableWrites();
    // The one rolled-back readiness probe that seeds people is tooling, not a
    // module writing the table (excused in DOCUMENTED_EXCEPTIONS). The filter
    // names that FILE, not the whole "(scripts tooling)" owner: the gate
    // excuses per owner, so any OTHER script that began writing this table
    // would otherwise slip past both the gate and this pin (#1215 audit L4).
    const owners = writes
      .filter(
        (write) =>
          write.table === "awcms_profiles" &&
          write.file !== "scripts/lib/channel-accounts-access-guards.ts" &&
          // Issue #1834: the rolled-back retention-sweep probe, the second
          // named probe file (excused in DOCUMENTED_EXCEPTIONS).
          write.file !== "scripts/security-readiness.ts" &&
          // Issue #1674: the website-intake readiness probe seeds a staff
          // identity inside its rolled-back transaction, the third named
          // probe file (excused per file in DOCUMENTED_EXCEPTIONS).
          write.file !== "scripts/lib/crm-lead-intake-readiness.ts"
      )
      .map((write) => write.owner);

    expect([...new Set(owners)].sort()).toEqual([
      "profile_identity",
      "tenant_admin"
    ]);
  }, 60000);

  test("#1215 audit L4: the tooling excused on the four identity tables is those three named probe files and no other", async () => {
    // The gate excuses by OWNER ("(scripts tooling)"), which is every script, so
    // a reason that says "confined to that one function" is a claim only this
    // test enforces: a second script writing these tables fails here.
    const writes = await collectTableWrites();
    const files = writes
      .filter(
        (write) =>
          [
            "awcms_channel_account_assignments",
            "awcms_profiles",
            "awcms_identities",
            "awcms_tenant_users"
          ].includes(write.table) && write.owner === "(scripts tooling)"
      )
      .map((write) => write.file);

    // Three named probe files, each one rolled-back transaction (the second is
    // Issue #1834's retention-sweep probe, the third is Issue #1674's
    // website-intake probe, which seeds one staff identity so a lead can name
    // an owner). A FOURTH file fails here.
    expect([...new Set(files)].sort()).toEqual([
      "scripts/lib/channel-accounts-access-guards.ts",
      "scripts/lib/crm-lead-intake-readiness.ts",
      "scripts/security-readiness.ts"
    ]);
  }, 60000);

  test("#1841: the media-registry probe exception is that ONE file; a second script writing those tables is a finding", () => {
    const MEDIA_PROBE_TABLES = [
      "awcms_site_profile",
      "awcms_blog_settings",
      "awcms_news_media_purge_tombstones"
    ];

    for (const table of MEDIA_PROBE_TABLES) {
      const entry = DOCUMENTED_EXCEPTIONS.find(
        (candidate) =>
          candidate.table === table &&
          candidate.reason.includes("probeMediaRegistryRetentionFloors")
      );

      expect(entry?.excusedFile, `${table} exception names its file`).toBe(
        "scripts/security-readiness.ts"
      );

      const writes = [
        {
          table,
          owner: "some_module",
          file: "src/modules/some-module/application/x.ts"
        },
        {
          table,
          owner: "(scripts tooling)",
          file: "scripts/security-readiness.ts"
        }
      ];

      // The reviewed probe file stays forgiven ...
      expect(findSharedTableWrites(writes)).toEqual([]);

      // ... any other script is the second writer again.
      const shared = findSharedTableWrites([
        ...writes,
        {
          table,
          owner: "(scripts tooling)",
          file: "scripts/planted-other-script.ts"
        }
      ]);

      expect(shared).toHaveLength(1);
      expect(shared[0]!.table).toBe(table);
    }
  });

  test("a MODULE-owner exception without excusedFile keeps forgiving the whole owner (unchanged behaviour)", () => {
    expect(
      findSharedTableWrites([
        {
          table: "awcms_roles",
          owner: "identity_access",
          file: "src/modules/identity-access/application/x.ts"
        },
        {
          table: "awcms_roles",
          owner: "tenant_admin",
          file: "src/modules/tenant-admin/application/anything.ts"
        }
      ])
    ).toEqual([]);
  });
  test("#1837 F4: the tooling excused on the four temporary-credential tables is scripts/security-readiness.ts and no other", async () => {
    // Same reading as the identity-table pin above: the gate excuses by OWNER,
    // so a reason that says "confined to the readiness probe" is enforced only
    // here. A new script writing a session table would not redden the gate.
    const writes = await collectTableWrites();
    const files = writes
      .filter(
        (write) =>
          [
            "awcms_sessions",
            "awcms_mfa_challenges",
            "awcms_session_handoff_codes",
            "awcms_oidc_auth_requests"
          ].includes(write.table) && write.owner === "(scripts tooling)"
      )
      .map((write) => write.file);

    expect([...new Set(files)].sort()).toEqual([
      "scripts/security-readiness.ts"
    ]);
  }, 60000);

  test("is wired into `bun run check`", async () => {
    const manifest = (await Bun.file("package.json").json()) as {
      scripts: Record<string, string>;
    };

    expect(manifest.scripts["modules:table-writes:check"]).toBeDefined();
    // A gate nobody runs is documentation with a shebang.
    expect(manifest.scripts.check).toContain("modules:table-writes:check");
  });
});

describe("tooling exceptions are per FILE (Issue #1902)", () => {
  const TOOLING = "(scripts tooling)";
  const MODULE_WRITE = {
    table: "awcms_sessions",
    owner: "identity_access",
    file: "src/modules/identity-access/application/session.ts"
  };

  test("a synthetic tooling script writing awcms_sessions is a finding", () => {
    // `awcms_sessions` has a reviewed tooling exception for ONE file. A brand
    // new script writing it used to be forgiven by the table-wide exception.
    const shared = findSharedTableWrites([
      MODULE_WRITE,
      {
        table: "awcms_sessions",
        owner: TOOLING,
        file: "scripts/security-readiness.ts"
      },
      {
        table: "awcms_sessions",
        owner: TOOLING,
        file: "scripts/planted-new-tool.ts"
      }
    ]);

    expect(shared).toHaveLength(1);
    expect(shared[0]!.table).toBe("awcms_sessions");
    expect(shared[0]!.writers.map((writer) => writer.file)).toContain(
      "scripts/planted-new-tool.ts"
    );
  });

  test("the same holds for EVERY table that has a tooling exception", () => {
    const tables = new Set(
      DOCUMENTED_EXCEPTIONS.filter(
        (entry) => entry.excusedOwner === TOOLING
      ).map((entry) => entry.table)
    );

    expect(tables.size).toBeGreaterThan(40);

    for (const table of tables) {
      const reviewed = DOCUMENTED_EXCEPTIONS.filter(
        (entry) => entry.excusedOwner === TOOLING && entry.table === table
      ).map((entry) => ({
        table,
        owner: TOOLING,
        file: entry.excusedFile!
      }));
      const base = [
        { table, owner: "some_module", file: "src/modules/some-module/x.ts" },
        ...reviewed
      ];

      expect(findSharedTableWrites(base), `${table} reviewed files`).toEqual(
        []
      );
      expect(
        findSharedTableWrites([
          ...base,
          { table, owner: TOOLING, file: "scripts/planted-new-tool.ts" }
        ]),
        `${table} planted script`
      ).toHaveLength(1);
    }
  });

  test("a tooling exception with no file forgives nothing", () => {
    const entry: DocumentedException = {
      table: "awcms_sessions",
      excusedOwner: TOOLING,
      reason: "x".repeat(100)
    };

    expect(
      findToolingExceptionProblems([entry], [], () => true).map(
        (problem) => problem.kind
      )
    ).toEqual(["no-file"]);
  });

  describe("findToolingExceptionProblems", () => {
    const FILE = "scripts/lib/planted-probe.ts";
    const entry = (excusedFile: string): DocumentedException => ({
      table: "awcms_sessions",
      excusedOwner: TOOLING,
      excusedFile,
      reason: "x".repeat(100)
    });
    const writes = [
      MODULE_WRITE,
      { table: "awcms_sessions", owner: TOOLING, file: FILE }
    ];
    const kinds = (
      entries: DocumentedException[],
      list = writes,
      exists: (path: string) => boolean = () => true
    ) =>
      findToolingExceptionProblems(entries, list, exists).map(
        (problem) => problem.kind
      );

    test("a correct entry is clean", () => {
      expect(kinds([entry(FILE)])).toEqual([]);
    });

    test("an entry pointing at a file that does not exist is a finding", () => {
      expect(kinds([entry(FILE)], writes, () => false)).toEqual([
        "missing-file"
      ]);
    });

    test("an entry whose file no longer writes the table is stale", () => {
      expect(kinds([entry(FILE)], [MODULE_WRITE])).toEqual(["stale"]);
      expect(
        kinds(
          [entry(FILE)],
          [
            MODULE_WRITE,
            {
              table: "awcms_sessions",
              owner: TOOLING,
              file: "scripts/other.ts"
            }
          ]
        )
      ).toEqual(["stale"]);
    });

    test("widening the entry to a glob or a directory is a finding", () => {
      for (const widened of [
        "scripts/lib/*.ts",
        "scripts/**/*.ts",
        "scripts/lib/",
        "scripts/lib",
        "scripts",
        "scripts/lib/{a,b}.ts",
        "scripts/../src/x.ts",
        "src/lib/x.ts",
        "scripts/lib/planted-probe.ts "
      ]) {
        expect(kinds([entry(widened)]), widened).toEqual(["not-an-exact-path"]);
      }
    });

    test("a duplicate (table, file) pair is a finding", () => {
      expect(kinds([entry(FILE), entry(FILE)])).toEqual(["duplicate"]);
    });

    test("an entry on a table no module writes is unneeded", () => {
      expect(
        kinds(
          [entry(FILE)],
          [{ table: "awcms_sessions", owner: TOOLING, file: FILE }]
        )
      ).toEqual(["unneeded"]);
    });
  });

  test("the real repository's tooling exceptions are all exact, existing, used and needed", async () => {
    const writes = await collectTableWrites();

    expect(
      findToolingExceptionProblems(DOCUMENTED_EXCEPTIONS, writes, (path) =>
        existsSync(path)
      ).map((problem) => problem.message)
    ).toEqual([]);
  }, 60000);

  test("every real tooling write is covered by an entry naming exactly its file", async () => {
    // The inventory, derived from the scanner itself: each (table, file) pair a
    // script really writes on a module-owned table has one entry, and each
    // entry has such a write. A mutation of either side reddens this.
    const writes = await collectTableWrites();
    const moduleTables = new Set(
      writes.filter((w) => w.owner !== TOOLING).map((w) => w.table)
    );
    const actual = new Set(
      writes
        .filter((w) => w.owner === TOOLING && moduleTables.has(w.table))
        .map((w) => `${w.table} <- ${w.file}`)
    );
    const listed = new Set(
      DOCUMENTED_EXCEPTIONS.filter(
        (entry) => entry.excusedOwner === TOOLING
      ).map((entry) => `${entry.table} <- ${entry.excusedFile}`)
    );

    expect([...actual].filter((pair) => !listed.has(pair))).toEqual([]);
    expect([...listed].filter((pair) => !actual.has(pair))).toEqual([]);
  }, 60000);
});
