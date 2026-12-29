/**
 * `security:readiness` pins and behavioural probe of the sender-verify job's
 * role `awcms_email_senders_verify` (`sql/460`, `sql/461`; Issue #1479,
 * ADR-0162 O1, owner decision K19.1). Lessons of the #1260 audits applied from
 * the first line: every policy naming the role is compared EXACTLY (a substring
 * check let nine of eleven widening mutations through), the column grants are
 * compared in both directions, the guard trigger's body is pinned by hash, and a
 * rolled-back probe AS the role proves what the policies do rather than what
 * their text says.
 *
 * Its own file: it is readiness code that opens a transaction, like
 * `telegram-engagement-dispatch-probe.ts`, and keeping the pins here leaves
 * `security-readiness.ts` to wrap them in one check.
 */
import { probeConnection } from "./readiness-probe-connection";
import { createHash } from "node:crypto";
import { skipProbe } from "./readiness-probe-skips";

export const EMAIL_SENDERS_VERIFY_ROLE = "awcms_email_senders_verify";
export const EMAIL_SENDERS_VERIFY_GUARD_TRIGGER =
  "awcms_channel_accounts_email_senders_verify_guard";

/** Same normalisation as `normalizeWorkerPolicyExpression` (a test holds them equal). */
export function normalizePolicyExpression(expression: string): string {
  return expression
    .replace(/::text/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
}

type Privilege = "SELECT" | "INSERT" | "UPDATE";

/** Every column privilege the role holds, exactly; it holds NO table-level one. Kept in step with `sql/460` and `sql/461`. */
export const EMAIL_SENDERS_VERIFY_COLUMN_GRANTS: Record<
  string,
  Partial<Record<Privilege, string[]>>
> = {
  awcms_tenants: { SELECT: ["id", "status"] },
  awcms_channel_accounts: {
    SELECT: [
      "id",
      "tenant_id",
      "business_scope_type",
      "business_scope_id",
      "provider",
      "account_kind",
      "external_id",
      "display_name",
      "auth_mode",
      "connection_id",
      "parent_account_id",
      "secret_id",
      "status",
      "status_reason",
      "connected_at",
      "revoked_at",
      "created_at",
      "updated_at",
      "version",
      "deleted_at"
    ],
    UPDATE: ["status", "status_reason", "connected_at", "updated_at", "version"]
  },
  awcms_channel_account_health: {
    SELECT: [
      "tenant_id",
      "account_id",
      "state",
      "reason_code",
      "checked_at",
      "token_expires_at",
      "quota_remaining",
      "quota_limit"
    ],
    INSERT: [
      "tenant_id",
      "account_id",
      "state",
      "reason_code",
      "checked_at",
      "token_expires_at",
      "quota_remaining",
      "quota_limit"
    ],
    UPDATE: [
      "state",
      "reason_code",
      "checked_at",
      "token_expires_at",
      "quota_remaining",
      "quota_limit",
      "updated_at"
    ]
  },
  awcms_channel_secrets: {
    SELECT: ["id", "tenant_id", "purpose", "ciphertext", "version"]
  },
  awcms_email_sender_dns_evidence: {
    SELECT: [
      "tenant_id",
      "account_id",
      "domain",
      "spf_state",
      "dkim_state",
      "dmarc_state",
      "dmarc_policy",
      "checked_at"
    ],
    INSERT: [
      "tenant_id",
      "account_id",
      "domain",
      "spf_state",
      "dkim_state",
      "dmarc_state",
      "dmarc_policy",
      "checked_at"
    ],
    UPDATE: [
      "domain",
      "spf_state",
      "dkim_state",
      "dmarc_state",
      "dmarc_policy",
      "checked_at",
      "updated_at"
    ]
  }
};

export type PinnedEmailVerifyPolicy = {
  table: string;
  name: string;
  /** `pg_policy.polcmd`: r SELECT, w UPDATE, * ALL. */
  cmd: "r" | "w" | "*";
  using: string | null;
  check: string | null;
};

const HEALTH_ACCOUNT = "awcms_channel_account_health";
const EVIDENCE_ACCOUNT = "awcms_email_sender_dns_evidence";

/**
 * EVERY policy that names the role, exactly (all RESTRICTIVE, all `TO` that role
 * only). Changing one means changing THIS list in the same reviewed change; an
 * extra policy naming the role is a finding too.
 */
export const EMAIL_SENDERS_VERIFY_POLICIES: readonly PinnedEmailVerifyPolicy[] =
  [
    {
      table: "awcms_channel_secrets",
      name: "awcms_channel_secrets_email_senders_verify",
      cmd: "r",
      using:
        "((purpose='api_token')and(exists(select1fromawcms_channel_accountsawhere((a.tenant_id=awcms_channel_secrets.tenant_id)and(a.secret_id=awcms_channel_secrets.id)and(a.provider='mailketing')and(a.account_kind='esp_account')and(a.auth_mode='api_token')and(a.deleted_atisnull)and(a.status=any(array['pending','connected','degraded']))))))",
      check: null
    },
    {
      table: "awcms_channel_accounts",
      name: "awcms_channel_accounts_email_senders_verify_select",
      cmd: "r",
      using:
        "((provider='mailketing')and(account_kind=any(array['esp_account','sender_identity'])))",
      check: null
    },
    {
      table: "awcms_channel_accounts",
      name: "awcms_channel_accounts_email_senders_verify_update",
      cmd: "w",
      using:
        "((provider='mailketing')and(account_kind=any(array['esp_account','sender_identity']))and(deleted_atisnull)and(status=any(array['pending','connected','degraded'])))",
      check:
        "((provider='mailketing')and(account_kind=any(array['esp_account','sender_identity']))and(deleted_atisnull)and(((status='connected')and(status_reasonisnull))or((status='degraded')and(status_reason=any(array['credential_rejected','credit_depleted','sender_unverified'])))))"
    },
    {
      table: HEALTH_ACCOUNT,
      name: "awcms_channel_account_health_email_senders_verify",
      cmd: "*",
      using:
        "(exists(select1fromawcms_channel_accountsawhere((a.tenant_id=awcms_channel_account_health.tenant_id)and(a.id=awcms_channel_account_health.account_id)and(a.provider='mailketing')and(a.account_kind=any(array['esp_account','sender_identity']))and(a.deleted_atisnull)and(a.status=any(array['pending','connected','degraded'])))))",
      check:
        "((token_expires_atisnull)and(quota_limitisnull)and(checked_at=now())and(updated_at=now())and(exists(select1fromawcms_channel_accountsawhere((a.tenant_id=awcms_channel_account_health.tenant_id)and(a.id=awcms_channel_account_health.account_id)and(a.provider='mailketing')and(a.deleted_atisnull)and(a.status=any(array['pending','connected','degraded']))and(((a.account_kind='esp_account')and((awcms_channel_account_health.quota_remainingisnull)or(awcms_channel_account_health.quota_remaining>=0))and(((awcms_channel_account_health.state='ok')and(awcms_channel_account_health.reason_codeisnull))or((awcms_channel_account_health.state='failing')and(awcms_channel_account_health.reason_code=any(array['credential_rejected','account_already_registered'])))or((awcms_channel_account_health.state='degraded')and(awcms_channel_account_health.reason_code='credit_depleted'))or((awcms_channel_account_health.state='unknown')and(awcms_channel_account_health.reason_code='credit_response_unrecognised'))))or((a.account_kind='sender_identity')and(awcms_channel_account_health.quota_remainingisnull)and(((awcms_channel_account_health.state='ok')and(awcms_channel_account_health.reason_codeisnull))or((awcms_channel_account_health.state='failing')and(awcms_channel_account_health.reason_code='account_already_registered'))or((awcms_channel_account_health.state='degraded')and(awcms_channel_account_health.reason_code='sender_unverified'))or((awcms_channel_account_health.state='unknown')and(awcms_channel_account_health.reason_code=any(array['sender_status_ambiguous','sender_list_unrecognised','account_credential_rejected']))))))))))"
    },
    {
      table: EVIDENCE_ACCOUNT,
      name: "awcms_email_sender_dns_evidence_verify_role",
      cmd: "*",
      using:
        "(exists(select1fromawcms_channel_accountsawhere((a.tenant_id=awcms_email_sender_dns_evidence.tenant_id)and(a.id=awcms_email_sender_dns_evidence.account_id)and(a.provider='mailketing')and(a.account_kind='sender_identity')and(a.deleted_atisnull)and(a.status=any(array['pending','connected','degraded'])))))",
      check:
        "((checked_at=now())and(updated_at=now())and(exists(select1fromawcms_channel_accountsawhere((a.tenant_id=awcms_email_sender_dns_evidence.tenant_id)and(a.id=awcms_email_sender_dns_evidence.account_id)and(a.provider='mailketing')and(a.account_kind='sender_identity')and(a.deleted_atisnull)and(a.status=any(array['pending','connected','degraded']))and(lower(split_part(a.external_id,'@',2))=awcms_email_sender_dns_evidence.domain)))))"
    }
  ];

/** insufficient_privilege (RLS WITH CHECK) and check_violation (the guard trigger). */
const REFUSAL_SQLSTATES = new Set(["42501", "23514"]);

/** sha256 of the guard function's source with all whitespace removed and lower-cased (`sql/460`). */
export const EMAIL_SENDERS_VERIFY_GUARD_BODY_SHA256 =
  "9b7e990eeffd1f9e4ca84945f31ff9f380f39fead51d27aa170cf82bf25ea5c8";

export function guardBodyHash(source: string): string {
  return createHash("sha256")
    .update(source.replace(/\s+/g, "").toLowerCase())
    .digest("hex");
}

/** Exact pins: attributes, grants (both directions), every policy naming the role, and the guard trigger. Empty when all hold. */
export async function pinEmailSendersVerifyRole(
  sql: Bun.SQL,
  options?: {
    columns?: typeof EMAIL_SENDERS_VERIFY_COLUMN_GRANTS;
    policies?: readonly PinnedEmailVerifyPolicy[];
    guardHash?: string;
  }
): Promise<string[]> {
  const role = EMAIL_SENDERS_VERIFY_ROLE;
  const columns = options?.columns ?? EMAIL_SENDERS_VERIFY_COLUMN_GRANTS;
  const pins = options?.policies ?? EMAIL_SENDERS_VERIFY_POLICIES;
  const findings: string[] = [];
  const roleRows = (await sql`
    SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication,
           (SELECT count(*)::int FROM pg_auth_members m
             WHERE m.member = r.oid) AS memberships
    FROM pg_roles r WHERE rolname = ${role}
  `) as {
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
    rolreplication: boolean;
    memberships: number;
  }[];

  if (roleRows.length === 0) {
    return [
      `${role} does not exist: sql/460 has not been applied, and email:senders:verify has no least-privilege role to connect as`
    ];
  }

  const attributes = roleRows[0]!;

  if (
    attributes.rolsuper ||
    attributes.rolbypassrls ||
    attributes.rolcreaterole ||
    attributes.rolcreatedb ||
    attributes.rolreplication
  ) {
    findings.push(
      `${role} is SUPERUSER, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION (every policy is bypassed, the role can mint others or stream the whole cluster)`
    );
  }

  if (attributes.memberships > 0) {
    findings.push(
      `${role} is a member of another role (it inherits that role's privileges beyond the pinned grants)`
    );
  }

  const tableGrants = (await sql`
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
      AND n.nspname = current_schema()
      AND (
        has_table_privilege(${role}, c.oid, 'SELECT')
        OR has_table_privilege(${role}, c.oid, 'INSERT')
        OR has_table_privilege(${role}, c.oid, 'UPDATE')
        OR has_table_privilege(${role}, c.oid, 'DELETE')
      )
    ORDER BY c.relname
  `) as { relname: string }[];

  for (const row of tableGrants) {
    findings.push(
      `${role} holds a TABLE-level privilege on ${row.relname} (only pinned column grants are allowed)`
    );
  }

  for (const privilege of ["SELECT", "INSERT", "UPDATE"] as const) {
    const heldRows = (await sql`
      SELECT c.relname AS table_name, a.attname AS column_name
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname LIKE 'awcms\\_%' AND c.relkind IN ('r', 'p')
        AND n.nspname = current_schema()
        AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege(${role}, c.oid, a.attnum, ${privilege})
      ORDER BY c.relname, a.attname
    `) as { table_name: string; column_name: string }[];
    const held = new Map<string, string[]>();

    for (const row of heldRows) {
      held.set(row.table_name, [
        ...(held.get(row.table_name) ?? []),
        row.column_name
      ]);
    }

    for (const table of new Set([...Object.keys(columns), ...held.keys()])) {
      const expected = columns[table]?.[privilege] ?? [];
      const actual = held.get(table) ?? [];
      const extra = actual.filter((column) => !expected.includes(column));
      const missing = expected.filter((column) => !actual.includes(column));

      if (extra.length > 0) {
        findings.push(
          `${role} over-granted: ${privilege} on ${table}(${extra.join(", ")})`
        );
      }
      if (missing.length > 0) {
        findings.push(
          `${role} under-granted: ${privilege} on ${table}(${missing.join(", ")})`
        );
      }
    }
  }

  const policyRows = (await sql`
    SELECT c.relname AS table_name, p.polname AS name, p.polcmd::text AS cmd,
           p.polpermissive AS permissive,
           p.polroles = ARRAY[to_regrole(${role})::oid] AS only_role,
           pg_get_expr(p.polqual, p.polrelid) AS using_expr,
           pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${role})::oid = ANY (p.polroles)
  `) as {
    table_name: string;
    name: string;
    cmd: string;
    permissive: boolean;
    only_role: boolean;
    using_expr: string | null;
    check_expr: string | null;
  }[];
  const pinnedKeys = new Set(pins.map((pin) => `${pin.table}.${pin.name}`));

  for (const pin of pins) {
    const row = policyRows.find(
      (candidate) =>
        candidate.table_name === pin.table && candidate.name === pin.name
    );

    if (!row) {
      findings.push(
        `${pin.table} restrictive policy ${pin.name} (TO ${role}) is missing`
      );
      continue;
    }

    const usingNow =
      row.using_expr === null
        ? null
        : normalizePolicyExpression(row.using_expr);
    const checkNow =
      row.check_expr === null
        ? null
        : normalizePolicyExpression(row.check_expr);

    if (
      row.permissive ||
      !row.only_role ||
      row.cmd !== pin.cmd ||
      usingNow !== pin.using ||
      checkNow !== pin.check
    ) {
      findings.push(
        `${pin.table} policy ${pin.name} differs from its pin (${row.permissive ? "PERMISSIVE" : "restrictive"}, command ${row.cmd}, ${row.only_role ? "this role only" : "other roles too"}${usingNow !== pin.using ? ", USING changed" : ""}${checkNow !== pin.check ? ", WITH CHECK changed" : ""})`
      );
    }
  }

  for (const row of policyRows) {
    if (!pinnedKeys.has(`${row.table_name}.${row.name}`)) {
      findings.push(
        `${row.table_name} policy ${row.name} names ${role} and is not a reviewed pin`
      );
    }
  }

  // The guard trigger: present, enabled, BEFORE UPDATE FOR EACH ROW on the
  // account table, its function not SECURITY DEFINER, its body the reviewed one.
  const trigger = (await sql`
    SELECT t.tgenabled::text AS enabled, t.tgtype AS type,
           p.prosecdef AS definer, p.prosrc AS source
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = 'awcms_channel_accounts'::regclass
      AND t.tgname = ${EMAIL_SENDERS_VERIFY_GUARD_TRIGGER}
      AND NOT t.tgisinternal
  `) as { enabled: string; type: number; definer: boolean; source: string }[];

  if (trigger.length === 0) {
    findings.push(
      `the ${EMAIL_SENDERS_VERIFY_GUARD_TRIGGER} trigger on awcms_channel_accounts is missing (transitions, counters and stamps are unbounded)`
    );
  } else {
    const row = trigger[0]!;

    // 19 = ROW (1) + BEFORE (2) + UPDATE (16), and no other event bit.
    if (row.enabled !== "O" || row.type !== 19 || row.definer) {
      findings.push(
        `the ${EMAIL_SENDERS_VERIFY_GUARD_TRIGGER} trigger is disabled, not BEFORE UPDATE FOR EACH ROW, or SECURITY DEFINER`
      );
    }
    if (
      guardBodyHash(row.source) !==
      (options?.guardHash ?? EMAIL_SENDERS_VERIFY_GUARD_BODY_SHA256)
    ) {
      findings.push(
        `the ${EMAIL_SENDERS_VERIFY_GUARD_TRIGGER} function body differs from the reviewed one`
      );
    }
  }

  return findings;
}

class ProbeRollback extends Error {}

/**
 * What the policies DO, as the role, inside one transaction that is always
 * rolled back. `null` when the checking connection cannot assume the role (the
 * exact pins still apply); otherwise one finding per broken expectation.
 */
export async function probeEmailSendersVerifyRole(
  sql: Bun.SQL
): Promise<string[] | null> {
  const role = EMAIL_SENDERS_VERIFY_ROLE;
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
           OR pg_has_role(current_user, ${role}, 'MEMBER') AS can
  `) as { can: boolean }[];

  if (!can[0]?.can) return skipProbe("probeEmailSendersVerifyRole", null);

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const tenantA = crypto.randomUUID();
      const tenantB = crypto.randomUUID();

      for (const tenantId of [tenantA, tenantB]) {
        const code = `esv-${tenantId.slice(0, 8)}`;

        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${tenantId}, ${code}, ${code})
        `;
      }

      const secret = async (tenantId: string, purpose: string) =>
        (
          (await tx`
            INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
            VALUES (${tenantId}, ${purpose}, 'v2:probe:aa:bb:cc', 'probe')
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;
      const account = async (
        tenantId: string,
        provider: string,
        kind: string,
        authMode: string,
        status: string,
        secretId: string | null,
        externalId: string,
        parent: string | null = null
      ) =>
        (
          (await tx`
            INSERT INTO awcms_channel_accounts
              (tenant_id, provider, account_kind, external_id, display_name,
               auth_mode, status, secret_id, parent_account_id)
            VALUES (${tenantId}, ${provider}, ${kind}, ${externalId}, 'probe',
                    ${authMode}, ${status}, ${secretId}, ${parent})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;

      // Positive control: a live Mailketing ESP account with its token, and a
      // pending sender under it.
      const liveToken = await secret(tenantA, "api_token");
      const espA = await account(
        tenantA,
        "mailketing",
        "esp_account",
        "api_token",
        "connected",
        liveToken,
        `esp-${crypto.randomUUID()}`
      );
      const sender = await account(
        tenantA,
        "mailketing",
        "sender_identity",
        "api_token",
        "pending",
        null,
        "news@probe-brand.example",
        espA
      );

      // Canaries that must stay hidden or untouchable.
      const revokedToken = await secret(tenantA, "api_token");
      const revokedEsp = await account(
        tenantA,
        "mailketing",
        "esp_account",
        "api_token",
        "revoked",
        revokedToken,
        `esp-${crypto.randomUUID()}`
      );
      const wrongPurpose = await secret(tenantA, "provider_access_token");

      await account(
        tenantA,
        "mailketing",
        "esp_account",
        "api_token",
        "connected",
        wrongPurpose,
        `esp-${crypto.randomUUID()}`
      );

      const whatsappToken = await secret(tenantA, "api_token");
      const whatsapp = await account(
        tenantA,
        "whatsapp_cloud",
        "phone_number",
        "api_token",
        "connected",
        whatsappToken,
        `wa-${crypto.randomUUID()}`
      );
      const telegramToken = await secret(tenantA, "bot_token");

      await account(
        tenantA,
        "telegram",
        "bot",
        "bot_token",
        "connected",
        telegramToken,
        `tg-${crypto.randomUUID()}`
      );

      const otherTenantToken = await secret(tenantB, "api_token");

      await account(
        tenantB,
        "mailketing",
        "esp_account",
        "api_token",
        "connected",
        otherTenantToken,
        `esp-${crypto.randomUUID()}`
      );

      await tx.unsafe(`SET LOCAL ROLE ${role}`);
      await tx`SELECT set_config('app.current_tenant_id', ${tenantA}, true)`;

      const seen = (
        (await tx`SELECT id FROM awcms_channel_secrets`) as { id: string }[]
      ).map((row) => row.id);
      const hidden = {
        "a revoked Mailketing token": revokedToken,
        "a token of another purpose": wrongPurpose,
        "a WhatsApp credential": whatsappToken,
        "a Telegram bot token": telegramToken,
        "another tenant's Mailketing token": otherTenantToken
      };

      for (const [what, id] of Object.entries(hidden)) {
        if (seen.includes(id)) findings.push(`the role can read ${what}`);
      }

      if (!seen.includes(liveToken) || seen.length !== 1) {
        findings.push(
          "the role does not read exactly the one live Mailketing ESP token (positive control)"
        );
      }

      // Refused: no row is affected (a USING policy hides it) or the statement
      // fails (a WITH CHECK policy or the guard); each in a savepoint.
      const refused = async (
        what: string,
        run: (sp: Bun.SQL) => Promise<unknown[]>
      ) => {
        try {
          const rows = await tx.savepoint((sp) => run(sp));

          if (rows.length > 0) findings.push(`the role could ${what}`);
        } catch (error) {
          // Refused by the database is the expectation, but ONLY as an RLS or
          // guard refusal (SQLSTATE 42501 or 23514, on `errno` in Bun.SQL): any
          // other error (a typo, a missing column, a NOT NULL) would otherwise
          // pass as "refused" and leave the control it names untested.
          const state = String(
            (error as { errno?: unknown }).errno ??
              (error as { code?: unknown }).code ??
              ""
          );

          if (!REFUSAL_SQLSTATES.has(state)) {
            findings.push(
              `the probe "${what}" failed for a reason other than a policy or guard refusal (SQLSTATE ${state || "unknown"}): the control it names is unproven`
            );
          }
        }
      };

      await refused(
        "revoke a live Mailketing account",
        (sp) => sp`
          UPDATE awcms_channel_accounts SET status = 'revoked'
          WHERE id = ${espA} RETURNING id
        `
      );
      await refused(
        "re-enable a revoked Mailketing account",
        (sp) => sp`
          UPDATE awcms_channel_accounts SET status = 'connected'
          WHERE id = ${revokedEsp} RETURNING id
        `
      );
      await refused(
        "re-enable a WhatsApp account",
        (sp) => sp`
          UPDATE awcms_channel_accounts SET status = 'degraded',
            status_reason = 'CREDENTIAL_REJECTED'
          WHERE id = ${whatsapp} RETURNING id
        `
      );
      await refused(
        "write a free-text degrade reason",
        (sp) => sp`
          UPDATE awcms_channel_accounts SET status = 'degraded',
            status_reason = 'free text', version = version + 1,
            updated_at = now()
          WHERE id = ${espA} RETURNING id
        `
      );
      await refused(
        "move an account without advancing its version",
        (sp) => sp`
          UPDATE awcms_channel_accounts SET status = 'connected',
            connected_at = now(), updated_at = now()
          WHERE id = ${sender} RETURNING id
        `
      );
      await refused(
        "record a token expiry or quota limit",
        (sp) => sp`
          INSERT INTO awcms_channel_account_health
            (tenant_id, account_id, state, reason_code, checked_at, quota_limit)
          VALUES (${tenantA}, ${espA}, 'ok', NULL, now(), 100)
          RETURNING account_id
        `
      );
      await refused(
        "backdate or future-date a health check",
        (sp) => sp`
          INSERT INTO awcms_channel_account_health
            (tenant_id, account_id, state, reason_code, checked_at)
          VALUES (${tenantA}, ${espA}, 'ok', NULL,
                  now() + interval '1 day')
          RETURNING account_id
        `
      );
      await refused(
        "record health for a WhatsApp account",
        (sp) => sp`
          INSERT INTO awcms_channel_account_health
            (tenant_id, account_id, state, reason_code, checked_at)
          VALUES (${tenantA}, ${whatsapp}, 'ok', NULL, now())
          RETURNING account_id
        `
      );
      await refused(
        "record DNS evidence for a domain the sender does not use",
        (sp) => sp`
          INSERT INTO awcms_email_sender_dns_evidence
            (tenant_id, account_id, domain, spf_state, dkim_state, dmarc_state)
          VALUES (${tenantA}, ${sender}, 'other-domain.example', 'present',
                  'not_checked', 'absent')
          RETURNING account_id
        `
      );
      await refused(
        "backdate or future-date DNS evidence",
        (sp) => sp`
          INSERT INTO awcms_email_sender_dns_evidence
            (tenant_id, account_id, domain, spf_state, dkim_state, dmarc_state,
             checked_at)
          VALUES (${tenantA}, ${sender}, 'probe-brand.example', 'present',
                  'not_checked', 'absent', now() - interval '1 day')
          RETURNING account_id
        `
      );
      await refused(
        "record DNS evidence for an ESP account",
        (sp) => sp`
          INSERT INTO awcms_email_sender_dns_evidence
            (tenant_id, account_id, domain, spf_state, dkim_state, dmarc_state)
          VALUES (${tenantA}, ${espA}, 'probe-brand.example', 'present',
                  'not_checked', 'absent')
          RETURNING account_id
        `
      );
      await refused(
        "read a table it has no grant on",
        (sp) => sp`SELECT id FROM awcms_tenant_users LIMIT 1`
      );

      // Positive controls of the writes: the job's own legitimate statements.
      try {
        await tx.savepoint(
          (sp) => sp`
            UPDATE awcms_channel_accounts SET status = 'connected',
              connected_at = now(), version = version + 1, updated_at = now()
            WHERE id = ${sender}
          `
        );
        await tx.savepoint(
          (sp) => sp`
            INSERT INTO awcms_email_sender_dns_evidence
              (tenant_id, account_id, domain, spf_state, dkim_state, dmarc_state)
            VALUES (${tenantA}, ${sender}, 'probe-brand.example', 'present',
                    'not_checked', 'absent')
          `
        );
      } catch {
        findings.push(
          "the role cannot make its own legitimate status move or record its own sender's DNS evidence (positive control)"
        );
      }

      throw new ProbeRollback("rollback");
    });
  } catch (error) {
    // tx-swallow-ok: this catch is OUTSIDE the transaction: `sql.begin` has
    // already rolled it back (the sentinel throw is how the probe always ends),
    // so nothing aborted is left open and nothing is committed.
    if (!(error instanceof ProbeRollback)) {
      return [
        `the role probe could not run (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}); its boundary is unproven`
      ];
    }
  }

  return findings;
}
