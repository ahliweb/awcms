/**
 * The behavioural probe of the social token role `awcms_social_token`
 * (sql/479, ADR-0174 slice S1, Issue #1473), used by
 * `scripts/security-readiness.ts`. It runs inside ONE transaction that is
 * always rolled back: it seeds two throwaway tenants with canaries, assumes
 * the role (`SET LOCAL ROLE`) and checks what it can READ and WRITE.
 *
 * The exact expression pins in `security-readiness.ts` say the policies and
 * the transition trigger are the reviewed ones; this probe says they DO what
 * the review assumed, whatever the text. Same pattern as
 * `telegram-engagement-dispatch-probe.ts`: its own file because it opens a
 * transaction.
 *
 * The PKCE verifier clause needs an OAuth state, which needs a real tenant
 * user; it is proven on a real login in
 * `tests/integration/social-token-role.integration.test.ts`, and pinned
 * exactly here.
 *
 * sql/670 (slice S3): a live token pointer moves only as the completion of a
 * LEASED refresh (a lease taken, released in the same step, the failure count
 * reset, a new access token), and the swap is ONE statement that also deletes
 * the old ciphertext; both are probed below, each with a positive control.
 * The leased-swap clause is defence in depth against a BUGGY job (a path that
 * repoints outside a refresh), NOT a bound on a compromised one: that role can
 * take its own lease and then move the pointer (ADR-0174 section 1, residual
 * risk), so the refused attempts below are the buggy-job shapes.
 *
 * sql/830 (Issue #1778, audit L1 and L2): the expiry of a live grant changes
 * only together with the refreshed access token, and an audit row names a
 * connection of its own tenant, provider and state, with at most the 50
 * Pages the exchange derives; each is probed below with a positive control.
 *
 * sql/900 (Issue #1839 item 2): the five actions that move a state also need
 * the connection to have been written by THIS transaction (`updated_at =
 * now()`).
 *
 * sql/831 (Issue #1825, audit M-1 of PR #1824): EVERY audit action names the
 * state its connection is in when the row is written. The probe below runs the
 * whole matrix, six actions against five states: each pair the reviewed table
 * admits must be written, each other pair must be refused, so a state added to
 * one action (or a table dropped) is a finding of that action by name.
 *
 * When the checking connection cannot assume the role (not a superuser and not
 * a member), the probe is not run (`ran: false`); the exact pins still apply.
 */

import { skipProbe } from "./readiness-probe-skips";

class ProbeRollback extends Error {}

export const PROBED_ROLE = "awcms_social_token";

export type SocialTokenProbeResult = { ran: boolean; findings: string[] };

const ENVELOPE = "v2:probe:aa:bb:cc";

/** One finding per broken expectation; `findings` is empty when the role behaves. */
export async function probeSocialTokenRole(
  sql: Bun.SQL
): Promise<SocialTokenProbeResult> {
  const can = (await sql`
    SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
           OR pg_has_role(current_user, ${PROBED_ROLE}, 'MEMBER') AS can
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeSocialTokenRole", { ran: false, findings: [] });
  }

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const tenantA = crypto.randomUUID();
      const tenantB = crypto.randomUUID();

      for (const tenantId of [tenantA, tenantB]) {
        const code = `stk-${tenantId.slice(0, 8)}`;

        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${tenantId}, ${code}, ${code})
        `;
      }

      const secret = async (tenantId: string, purpose: string) =>
        (
          (await tx`
            INSERT INTO awcms_channel_secrets
              (tenant_id, purpose, ciphertext, key_id, created_at)
            VALUES (${tenantId}, ${purpose}, ${ENVELOPE}, 'probe',
                    now() - interval '1 minute')
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;
      const connection = async (
        tenantId: string,
        provider: string,
        grantState: string,
        refs: { access?: string; refresh?: string; code?: string }
      ) =>
        (
          (await tx`
            INSERT INTO awcms_channel_provider_connections
              (tenant_id, provider, auth_mode, grant_state, access_secret_id,
               refresh_secret_id, pending_code_secret_id)
            VALUES (${tenantId}, ${provider}, 'oauth2', ${grantState},
                    ${refs.access ?? null}, ${refs.refresh ?? null},
                    ${refs.code ?? null})
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;

      // Positive controls: what the exchange and refresh need.
      const pendingCode = await secret(tenantA, "oauth_authorization_code");
      // YouTube: since sql/482 a Facebook hand-off is never activated as a
      // grant of its own (security audit L1 of PR #1638), so the activation
      // positive control uses a provider that grants to one channel.
      const pending = await connection(tenantA, "youtube", "pending", {
        code: pendingCode
      });
      const facebookCode = await secret(tenantA, "oauth_authorization_code");
      const facebookPending = await connection(tenantA, "facebook", "pending", {
        code: facebookCode
      });
      // A real authorization whose hand-off still holds its code: nobody has
      // claimed it. The purpose trigger of sql/1110 refuses an id that names no
      // state, so a made-up one would no longer test the derivation guard.
      const unclaimedState = await (async () => {
        const [profile] = (await tx`
          INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
          VALUES (${tenantA}, 'person', 'probe') RETURNING id
        `) as { id: string }[];
        const [identity] = (await tx`
          INSERT INTO awcms_identities
            (tenant_id, profile_id, login_identifier, password_hash)
          VALUES (${tenantA}, ${profile!.id},
                  ${`probe-${tenantA.slice(0, 8)}@example.test`}, 'x')
          RETURNING id
        `) as { id: string }[];
        const [person] = (await tx`
          INSERT INTO awcms_tenant_users (tenant_id, identity_id)
          VALUES (${tenantA}, ${identity!.id}) RETURNING id
        `) as { id: string }[];
        const [state] = (await tx`
          INSERT INTO awcms_channel_oauth_states
            (tenant_id, provider, state_hash, initiated_by, redirect_uri_hash,
             expires_at, consumed_at)
          VALUES (${tenantA}, 'facebook',
                  'sha256:' || encode(sha256(${tenantA}::bytea), 'hex'),
                  ${person!.id},
                  'sha256:' || encode(sha256('probe'::bytea), 'hex'),
                  now() + interval '10 minutes', now())
          RETURNING id
        `) as { id: string }[];

        await tx`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, oauth_state_id,
             pending_code_secret_id)
          VALUES (${tenantA}, 'facebook', 'oauth2', 'pending', ${state!.id},
                  ${await secret(tenantA, "oauth_authorization_code")})
        `;

        return state!.id;
      })();
      const liveAccess = await secret(tenantA, "provider_access_token");
      const liveRefresh = await secret(tenantA, "provider_refresh_token");
      const live = await connection(tenantA, "youtube", "active", {
        access: liveAccess,
        refresh: liveRefresh
      });
      // sql/830 (L1) probes a lengthened and a cleared expiry, so the live
      // grant needs an expiry to lengthen or clear.
      await tx`
        UPDATE awcms_channel_provider_connections
        SET expires_at = now() + interval '2 days'
        WHERE id = ${live}
      `;
      const expiredAccess = await secret(tenantA, "provider_access_token");

      const expiredConnection = await connection(
        tenantA,
        "instagram",
        "expired",
        {
          access: expiredAccess
        }
      );

      // Canaries that must stay hidden.
      const failedAccess = await secret(tenantA, "provider_access_token");
      const failed = await connection(tenantA, "facebook", "active", {
        access: failedAccess
      });

      await tx`
        UPDATE awcms_channel_provider_connections SET grant_state = 'failed'
        WHERE id = ${failed}
      `;

      // sql/831: the state matrix needs one connection per state, and the role
      // reads a `revoked` row since sql/482 (it holds no credential).
      const revokedConnection = await connection(
        tenantA,
        "tiktok",
        "revoked",
        {}
      );

      // sql/900 (Issue #1839 item 2): the same four states, but written long
      // before this transaction. The role may name the state; it may not name
      // a transition this transaction did not make.
      const agedConnections: Record<string, { id: string; provider: string }> =
        {};

      for (const [state, provider] of [
        ["active", "youtube"],
        ["expired", "instagram"],
        ["failed", "facebook"],
        ["revoked", "tiktok"]
      ] as const) {
        const aged = await connection(tenantA, provider, state, {});

        await tx`
          UPDATE awcms_channel_provider_connections
          SET updated_at = now() - interval '7 days'
          WHERE id = ${aged}
        `;
        agedConnections[state] = { id: aged, provider };
      }

      const whatsappCode = await secret(tenantA, "oauth_authorization_code");
      const whatsappPending = await connection(
        tenantA,
        "whatsapp_cloud",
        "pending",
        { code: whatsappCode }
      );
      const whatsappAccess = await secret(tenantA, "provider_access_token");
      const whatsappLive = await connection(
        tenantA,
        "whatsapp_cloud",
        "active",
        { access: whatsappAccess }
      );
      // A WhatsApp Cloud number's OWN token (account `secret_id`), the shape
      // security audit M1 aimed a social connection at.
      const whatsappAccountToken = await secret(
        tenantA,
        "provider_access_token"
      );

      await tx`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, secret_id)
        VALUES (${tenantA}, 'whatsapp_cloud', 'phone_number',
                ${`probe-${crypto.randomUUID()}`}, 'probe', 'oauth2',
                'connected', ${whatsappAccountToken})
      `;

      const whatsappRefresh = await secret(tenantA, "provider_refresh_token");

      await tx`
        UPDATE awcms_channel_provider_connections
        SET refresh_secret_id = ${whatsappRefresh}
        WHERE id = ${whatsappLive}
      `;

      const unreferencedAccess = await secret(tenantA, "provider_access_token");
      const botToken = await secret(tenantA, "bot_token");
      const webhookSecret = await secret(tenantA, "webhook_signing_secret");
      const apiToken = await secret(tenantA, "api_token");
      // A refresh token reached through the ACCESS column (purpose mismatch).
      const misfiled = await secret(tenantA, "provider_refresh_token");

      await connection(tenantA, "tiktok", "active", { access: misfiled });

      const otherAccess = await secret(tenantB, "provider_access_token");

      const otherTenantConnection = await connection(
        tenantB,
        "facebook",
        "active",
        {
          access: otherAccess
        }
      );

      // sql/482 (slice S2) fixtures: Page connections for the unclaimed
      // sweep, one claimed by an account, one too young, one old and free.
      const page = async (createdAt: string, subject: string) => {
        const access = await secret(tenantA, "provider_access_token");
        const rows = (await tx`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, access_secret_id,
             external_subject_id, created_at)
          VALUES (${tenantA}, 'facebook', 'oauth2', 'active', ${access},
                  ${subject}, now() - ${createdAt}::interval)
          RETURNING id
        `) as { id: string }[];

        return { id: rows[0]!.id, access };
      };
      const youngPage = await page("1 hour", "9001");
      // Security audit L3 of PR #1638: a WhatsApp account bound to its
      // connection; the role must not see that row at all.
      await tx`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, connection_id)
        VALUES (${tenantA}, 'whatsapp_cloud', 'phone_number',
                ${`probe-${crypto.randomUUID()}`}, 'probe', 'oauth2',
                'connected', ${whatsappLive})
      `;
      const claimedPage = await page("3 days", "9002");
      const freePage = await page("3 days", "9003");

      await tx`
        INSERT INTO awcms_channel_accounts
          (tenant_id, provider, account_kind, external_id, display_name,
           auth_mode, status, connection_id)
        VALUES (${tenantA}, 'facebook', 'page',
                ${`probe-${crypto.randomUUID()}`}, 'probe', 'oauth2',
                'connected', ${claimedPage.id})
      `;

      await tx.unsafe(`SET LOCAL ROLE ${PROBED_ROLE}`);
      await tx`SELECT set_config('app.current_tenant_id', ${tenantA}, true)`;

      const seen = (
        (await tx`SELECT id FROM awcms_channel_secrets`) as { id: string }[]
      ).map((row) => row.id);
      const hidden: Record<string, string> = {
        "the token of an active -> failed connection": failedAccess,
        "a WhatsApp pending code": whatsappCode,
        "a WhatsApp access token": whatsappAccess,
        "a WhatsApp number's own token": whatsappAccountToken,
        "a WhatsApp refresh token": whatsappRefresh,
        "an unreferenced access token": unreferencedAccess,
        "a bot token": botToken,
        "a webhook signing secret": webhookSecret,
        "an API token": apiToken,
        "a refresh token pointed to as an access token": misfiled,
        "another tenant's access token": otherAccess
      };

      for (const [what, id] of Object.entries(hidden)) {
        if (seen.includes(id)) findings.push(`the token role can read ${what}`);
      }

      for (const [what, id] of Object.entries({
        "a pending social code": pendingCode,
        "a live access token": liveAccess,
        "a live refresh token": liveRefresh,
        "an expired grant's access token": expiredAccess
      })) {
        if (!seen.includes(id)) {
          findings.push(
            `the token role cannot read ${what} (positive control)`
          );
        }
      }

      const seenConnections = (
        (await tx`SELECT id FROM awcms_channel_provider_connections`) as {
          id: string;
        }[]
      ).map((row) => row.id);

      for (const [what, id] of Object.entries({
        "a WhatsApp pending connection": whatsappPending,
        "a WhatsApp live connection": whatsappLive
      })) {
        if (seenConnections.includes(id))
          findings.push(`the token role can read ${what}`);
      }

      // Writes that must be refused: either no row is affected (a USING
      // policy hides it) or the statement fails (a WITH CHECK policy, a
      // trigger or a missing grant); each in a savepoint so the probe goes on.
      // Audit L5: only the refusals the controls raise count as a refusal
      // (privilege or RLS 42501, the guard 23514, a unique index 23505); any
      // other error (a broken fixture, a missing column) is a finding, so a
      // probe that fails for the wrong reason cannot pass.
      const refused = async (
        what: string,
        run: (sp: Bun.SQL) => Promise<unknown[]>
      ) => {
        try {
          const rows = await tx.savepoint((sp) => run(sp));

          if (rows.length > 0) findings.push(`the token role could ${what}`);
        } catch (error) {
          const state = String((error as { errno?: unknown }).errno ?? "");

          if (!["42501", "23514", "23505"].includes(state)) {
            findings.push(
              `the attempt to ${what} failed for an unexpected reason (SQLSTATE ${state || "none"}); the control is unproven`
            );
          }
        }
      };

      for (const purpose of [
        "webhook_signing_secret",
        "api_token",
        "bot_token",
        "device_key",
        "oauth_authorization_code",
        "oauth_pkce_verifier"
      ]) {
        // No RETURNING: it would apply the READ policy to the new row and
        // hide a widened INSERT behind a refused read.
        await refused(`insert a ${purpose} secret`, async (sp) => {
          await sp`
            INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
            VALUES (${tenantA}, ${purpose}, ${ENVELOPE}, 'probe')
          `;

          return [purpose];
        });
      }
      // The `created_by IS NULL` bound needs a real tenant user to be tested
      // (the stamp is a foreign key, which would refuse first); it is proven
      // on a real login in the integration test and pinned exactly here.
      await refused(
        "revive an expired grant",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'active', version = version + 1, updated_at = now()
        WHERE id IN (SELECT id FROM awcms_channel_provider_connections
                     WHERE grant_state = 'expired')
        RETURNING id
      `
      );
      await refused(
        "revive a failed grant",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'active', version = version + 1, updated_at = now()
        WHERE id = ${failed} RETURNING id
      `
      );
      await refused(
        "revoke a grant (an operator action)",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'revoked', access_secret_id = NULL,
            refresh_secret_id = NULL, version = version + 1, updated_at = now()
        WHERE id = ${live} RETURNING id
      `
      );
      await refused(
        "activate a pending grant whose hand-off is not erased",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'active', access_secret_id = ${liveAccess},
            version = version + 1, updated_at = now()
        WHERE id = ${pending} RETURNING id
      `
      );
      await refused(
        "change a live grant's scopes",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET granted_scopes = ARRAY['pages_manage_posts', 'ads_management'],
            version = version + 1, updated_at = now()
        WHERE id = ${live} RETURNING id
      `
      );
      await refused(
        "jump a connection's version",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections SET version = 2147483647
        WHERE id = ${live} RETURNING id
      `
      );
      // Security audit M1: aim a live social connection at a credential that
      // is not its own, then read it. Every pointer target below exists and
      // has the right purpose; only freshness and uniqueness refuse it.
      for (const [what, set] of [
        [
          "point a social connection at a WhatsApp connection's token",
          { access: whatsappAccess }
        ],
        [
          "point a social connection at a WhatsApp number's own token",
          { access: whatsappAccountToken }
        ],
        [
          "point a social connection at an unreferenced token",
          { access: unreferencedAccess }
        ],
        [
          "point a social connection at a WhatsApp refresh token",
          { refresh: whatsappRefresh }
        ],
        [
          "point a social connection at another social connection's token",
          { access: expiredAccess }
        ]
      ] as const) {
        await refused(what, async (sp) => {
          const moved = (await sp`
            UPDATE awcms_channel_provider_connections
            SET access_secret_id = ${"access" in set ? set.access : liveAccess},
                refresh_secret_id = ${"refresh" in set ? set.refresh : liveRefresh},
                version = version + 1, updated_at = now()
            WHERE id = ${live} RETURNING id
          `) as unknown[];
          const target = "access" in set ? set.access : set.refresh;
          const read = (await sp`
            SELECT ciphertext FROM awcms_channel_secrets WHERE id = ${target}
          `) as unknown[];

          return moved.length > 0 || read.length > 0 ? [what] : [];
        });
      }

      await refused(
        "set an expiry ten years ahead",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET expires_at = now() + interval '10 years',
            version = version + 1, updated_at = now()
        WHERE id = ${live} RETURNING id
      `
      );
      await refused(
        "park a refresh lease for a week",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET refresh_lease_until = now() + interval '7 days',
            version = version + 1, updated_at = now()
        WHERE id = ${live} RETURNING id
      `
      );
      await refused(
        "update without moving the version",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET refresh_failure_count = 1
        WHERE id = ${live} RETURNING id
      `
      );

      await refused(
        "move a connection to another provider",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections SET provider = 'whatsapp_cloud'
        WHERE id = ${live} RETURNING id
      `
      );
      await refused(
        "move a connection to another business scope",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections
        SET business_scope_type = 'office', business_scope_id = ${crypto.randomUUID()}
        WHERE id = ${live} RETURNING id
      `
      );
      await refused(
        "set a connection's external subject",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections SET external_subject_id = '1'
        WHERE id = ${live} RETURNING id
      `
      );
      await refused(
        "update a WhatsApp connection",
        (sp) => sp`
        UPDATE awcms_channel_provider_connections SET refresh_failure_count = 1
        WHERE id = ${whatsappLive} RETURNING id
      `
      );
      await refused(
        "delete a WhatsApp credential",
        (sp) => sp`
        DELETE FROM awcms_channel_secrets WHERE id = ${whatsappAccess}
        RETURNING id
      `
      );
      await refused(
        "delete a webhook signing secret",
        (sp) => sp`
        DELETE FROM awcms_channel_secrets WHERE id = ${webhookSecret}
        RETURNING id
      `
      );
      await refused(
        "overwrite a token's ciphertext",
        (sp) => sp`
        UPDATE awcms_channel_secrets SET ciphertext = ${ENVELOPE}
        WHERE id = ${liveAccess} RETURNING id
      `
      );
      await refused(
        "read the account list",
        (sp) => sp`SELECT id FROM awcms_channel_accounts LIMIT 1`
      );

      // sql/482 (ADR-0174 slice S2): the per-Page INSERT, the two closing
      // transitions, the audit rows and the orphan bound.
      await refused("insert a WhatsApp connection", async (sp) => {
        await sp`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, external_subject_id,
             oauth_state_id)
          VALUES (${tenantA}, 'whatsapp_cloud', 'oauth2', 'active', '1',
                  ${crypto.randomUUID()})
        `;

        return ["inserted"];
      });
      await refused(
        "derive a Page connection without a claimed hand-off",
        async (sp) => {
          const fresh = (
            (await sp`
              INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
              VALUES (${tenantA}, 'provider_access_token', ${ENVELOPE}, 'probe')
              RETURNING id
            `) as { id: string }[]
          )[0]!.id;

          await sp`
            INSERT INTO awcms_channel_provider_connections
              (tenant_id, provider, auth_mode, grant_state, issued_at,
               access_secret_id, oauth_state_id, external_subject_id,
               scope_list_hash)
            VALUES (${tenantA}, 'facebook', 'oauth2', 'active', now(), ${fresh},
                    ${unclaimedState}, '9100',
                    'sha256:' || encode(sha256(''::bytea), 'hex'))
          `;

          return ["inserted"];
        }
      );

      const revokeUnclaimed = (sp: Bun.SQL, id: string) => sp`
        WITH erased AS (
          DELETE FROM awcms_channel_secrets
          WHERE id IN (SELECT access_secret_id FROM awcms_channel_provider_connections
                       WHERE id = ${id})
          RETURNING id
        )
        UPDATE awcms_channel_provider_connections
        SET grant_state = 'revoked', revoked_at = now(), access_secret_id = NULL,
            refresh_secret_id = NULL, version = version + 1, updated_at = now()
        WHERE id = ${id}
        RETURNING id
      `;

      await refused("revoke a Page connection younger than 24 hours", (sp) =>
        revokeUnclaimed(sp, youngPage.id)
      );
      await refused("revoke a Page connection an account claims", (sp) =>
        revokeUnclaimed(sp, claimedPage.id)
      );
      await refused(
        "write an audit row outside its three actions",
        async (sp) => {
          await sp`
          INSERT INTO awcms_audit_events
            (tenant_id, module_key, action, resource_type, resource_id,
             severity, message, attributes)
          VALUES (${tenantA}, 'channel_accounts', 'channel_accounts.account.delete',
                  'channel_provider_connection', ${live}, 'info',
                  'A provider connection hand-off was exchanged and its tokens stored.',
                  '{}'::jsonb)
        `;

          return ["inserted"];
        }
      );
      await refused("write a token into an audit row", async (sp) => {
        await sp`
          INSERT INTO awcms_audit_events
            (tenant_id, module_key, action, resource_type, resource_id,
             severity, message, attributes)
          VALUES (${tenantA}, 'channel_accounts',
                  'channel_accounts.connection.exchange_failed',
                  'channel_provider_connection', ${live}, 'warning',
                  'A provider connection hand-off could not be exchanged; the person must authorise again.',
                  ${{ code: "EAAGtokenvalue" }}::jsonb)
        `;

        return ["inserted"];
      });
      await refused(
        "leave a token it stored without a connection",
        async (sp) => {
          await sp`
          INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
          VALUES (${tenantA}, 'provider_access_token', ${ENVELOPE}, 'probe')
        `;

          // Fires the deferred check now instead of at commit.
          await sp`SET CONSTRAINTS awcms_channel_secrets_social_token_referenced IMMEDIATE`;

          return ["left an orphan"];
        }
      );
      await tx`SET CONSTRAINTS awcms_channel_secrets_social_token_referenced DEFERRED`;

      // Security audit L1 of PR #1638: the user token of a Facebook grant has
      // nowhere to land: no activation of the hand-off, no refresh token.
      await refused(
        "activate a Facebook hand-off as a grant of its own (the user token)",
        async (sp) => {
          await sp`DELETE FROM awcms_channel_secrets WHERE id = ${facebookCode}`;

          const fresh = (
            (await sp`
              INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
              VALUES (${tenantA}, 'provider_access_token', ${ENVELOPE}, 'probe')
              RETURNING id
            `) as { id: string }[]
          )[0]!.id;

          return (await sp`
            UPDATE awcms_channel_provider_connections
            SET grant_state = 'active', access_secret_id = ${fresh},
                scope_list_hash = 'sha256:' || encode(sha256(''::bytea), 'hex'),
                version = version + 1, updated_at = now()
            WHERE id = ${facebookPending} RETURNING id
          `) as unknown[];
        }
      );
      await refused(
        "store a refresh token on a Facebook connection",
        async (sp) => {
          const fresh = (
            (await sp`
              INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
              VALUES (${tenantA}, 'provider_refresh_token', ${ENVELOPE}, 'probe')
              RETURNING id
            `) as { id: string }[]
          )[0]!.id;

          return (await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_secret_id = ${fresh}, version = version + 1,
                updated_at = now()
            WHERE id = ${youngPage.id} RETURNING id
          `) as unknown[];
        }
      );

      const whatsappClaims = (await tx`
        SELECT connection_id FROM awcms_channel_accounts
        WHERE connection_id = ${whatsappLive}
      `) as unknown[];

      if (whatsappClaims.length > 0) {
        findings.push(
          "the token role can read a WhatsApp account's connection binding"
        );
      }

      const claimColumns = (await tx`
        SELECT connection_id FROM awcms_channel_accounts
        WHERE connection_id = ${claimedPage.id}
      `) as unknown[];

      if (claimColumns.length !== 1) {
        findings.push(
          "the token role cannot see that an account claims a connection (positive control)"
        );
      }

      try {
        await tx.savepoint(async (sp) => {
          const revoked = (await revokeUnclaimed(sp, freePage.id)) as unknown[];
          const left = (await sp`
            SELECT id FROM awcms_channel_secrets WHERE id = ${freePage.access}
          `) as unknown[];

          if (revoked.length !== 1 || left.length !== 0) {
            throw new Error("unclaimed revoke left its token");
          }

          const state = (await sp`
            SELECT grant_state FROM awcms_channel_provider_connections WHERE id = ${freePage.id}
          `) as { grant_state: string }[];

          if (state[0]?.grant_state !== "revoked") {
            throw new Error("unclaimed revoke did not revoke");
          }
        });
      } catch (error) {
        findings.push(
          `the token role cannot revoke an unclaimed Page connection with its token (positive control: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`
        );
      }

      // sql/670 (ADR-0174 slice S3): a live pointer moves only inside a
      // leased refresh. Each attempt stores its own fresh token first, so
      // only the lease conditions can refuse it. These are the shapes of a
      // BUGGY job (defence in depth); a job that takes the lease itself and
      // then moves the pointer is allowed, and is the residual risk of
      // ADR-0174 section 1, not something this clause bounds.
      const freshAccess = async (sp: Bun.SQL) =>
        (
          (await sp`
            INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
            VALUES (${tenantA}, 'provider_access_token', ${ENVELOPE}, 'probe')
            RETURNING id
          `) as { id: string }[]
        )[0]!.id;

      await refused(
        "move a live token pointer outside a leased refresh (no lease taken: the buggy-job shape)",
        async (sp) => {
          const fresh = await freshAccess(sp);

          return (await sp`
            UPDATE awcms_channel_provider_connections
            SET access_secret_id = ${fresh}, refresh_lease_until = NULL,
                refresh_failure_count = 0, version = version + 1,
                updated_at = now()
            WHERE id = ${live} AND refresh_lease_until IS NULL RETURNING id
          `) as unknown[];
        }
      );
      await refused(
        "move a live token pointer and keep the refresh lease held",
        async (sp) => {
          const fresh = await freshAccess(sp);

          await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_lease_until = now() + interval '30 seconds',
                version = version + 1, updated_at = now()
            WHERE id = ${live}
          `;

          return (await sp`
            UPDATE awcms_channel_provider_connections
            SET access_secret_id = ${fresh},
                refresh_lease_until = now() + interval '30 seconds',
                refresh_failure_count = 0, version = version + 1,
                updated_at = now()
            WHERE id = ${live} RETURNING id
          `) as unknown[];
        }
      );
      await refused(
        "move a live token pointer without resetting the failure count",
        async (sp) => {
          const fresh = await freshAccess(sp);

          await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_lease_until = now() + interval '30 seconds',
                refresh_failure_count = 3, version = version + 1,
                updated_at = now()
            WHERE id = ${live}
          `;

          return (await sp`
            UPDATE awcms_channel_provider_connections
            SET access_secret_id = ${fresh}, refresh_lease_until = NULL,
                version = version + 1, updated_at = now()
            WHERE id = ${live} RETURNING id
          `) as unknown[];
        }
      );
      await refused(
        "move only a live refresh pointer, leaving the access token",
        async (sp) => {
          const fresh = (
            (await sp`
              INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
              VALUES (${tenantA}, 'provider_refresh_token', ${ENVELOPE}, 'probe')
              RETURNING id
            `) as { id: string }[]
          )[0]!.id;

          await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_lease_until = now() + interval '30 seconds',
                version = version + 1, updated_at = now()
            WHERE id = ${live}
          `;

          return (await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_secret_id = ${fresh}, refresh_lease_until = NULL,
                refresh_failure_count = 0, version = version + 1,
                updated_at = now()
            WHERE id = ${live} RETURNING id
          `) as unknown[];
        }
      );
      await refused(
        "set an expiry already in the past with a refreshed token",
        async (sp) => {
          const fresh = await freshAccess(sp);

          await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_lease_until = now() + interval '30 seconds',
                version = version + 1, updated_at = now()
            WHERE id = ${live}
          `;

          return (await sp`
            UPDATE awcms_channel_provider_connections
            SET access_secret_id = ${fresh}, refresh_lease_until = NULL,
                refresh_failure_count = 0,
                expires_at = now() - interval '1 minute',
                version = version + 1, updated_at = now()
            WHERE id = ${live} RETURNING id
          `) as unknown[];
        }
      );
      await refused(
        "write a refresh audit row carrying provider text",
        async (sp) => {
          await sp`
            INSERT INTO awcms_audit_events
              (tenant_id, module_key, action, resource_type, resource_id,
               severity, message, attributes)
            VALUES (${tenantA}, 'channel_accounts',
                    'channel_accounts.connection.refresh_failed',
                    'channel_provider_connection', ${live}, 'warning',
                    'A provider connection token refresh failed; the next attempt follows after the retry interval.',
                    ${{ provider: "youtube", code: "invalid token EAAGtokenvalue" }}::jsonb)
          `;

          return ["inserted"];
        }
      );
      await refused(
        "write a refresh audit row at the wrong severity",
        async (sp) => {
          await sp`
            INSERT INTO awcms_audit_events
              (tenant_id, module_key, action, resource_type, resource_id,
               severity, message, attributes)
            VALUES (${tenantA}, 'channel_accounts',
                    'channel_accounts.connection.reauthorisation_required',
                    'channel_provider_connection', ${expiredConnection}, 'info',
                    'A provider connection could not be refreshed and is no longer usable; the person must authorise again.',
                    ${{ provider: "instagram", code: "INVALID_GRANT" }}::jsonb)
          `;

          return ["inserted"];
        }
      );

      // sql/830 (Issue #1778, audit L2): an audit row names a connection of
      // its own tenant, of its own provider, in the state its action implies,
      // and counts at most the 50 Pages the exchange derives. Every attempt
      // below is otherwise well-formed, so only that bound can refuse it.
      const audit = (
        sp: Bun.SQL,
        resourceId: string,
        action: string,
        severity: string,
        message: string,
        attributes: Record<string, unknown>
      ) => sp`
        INSERT INTO awcms_audit_events
          (tenant_id, module_key, action, resource_type, resource_id,
           severity, message, attributes)
        VALUES (${tenantA}, 'channel_accounts', ${action},
                'channel_provider_connection', ${resourceId}, ${severity},
                ${message}, ${attributes}::jsonb)
      `;
      const FAILED_MESSAGE =
        "A provider connection token refresh failed; the next attempt follows after the retry interval.";
      const REAUTH_MESSAGE =
        "A provider connection could not be refreshed and is no longer usable; the person must authorise again.";
      const COMPLETED_MESSAGE =
        "A provider connection hand-off was exchanged and its tokens stored.";

      await refused(
        "write an audit row for a uuid that is no connection",
        async (sp) => {
          await audit(
            sp,
            crypto.randomUUID(),
            "channel_accounts.connection.refresh_failed",
            "warning",
            FAILED_MESSAGE,
            { provider: "youtube", code: "PROVIDER_DOWN" }
          );

          return ["inserted"];
        }
      );
      await refused(
        "write an audit row for another tenant's connection",
        async (sp) => {
          await audit(
            sp,
            otherTenantConnection,
            "channel_accounts.connection.refresh_failed",
            "warning",
            FAILED_MESSAGE,
            { provider: "facebook", code: "PROVIDER_DOWN" }
          );

          return ["inserted"];
        }
      );
      await refused(
        "write a reauthorisation row for a grant that is still active",
        async (sp) => {
          await audit(
            sp,
            live,
            "channel_accounts.connection.reauthorisation_required",
            "warning",
            REAUTH_MESSAGE,
            { provider: "youtube", code: "INVALID_GRANT" }
          );

          return ["inserted"];
        }
      );
      await refused(
        "write a refresh_failed row for a grant that already ended",
        async (sp) => {
          await audit(
            sp,
            expiredConnection,
            "channel_accounts.connection.refresh_failed",
            "warning",
            FAILED_MESSAGE,
            { provider: "instagram", code: "PROVIDER_DOWN" }
          );

          return ["inserted"];
        }
      );
      await refused(
        "write an audit row naming another provider than the connection's",
        async (sp) => {
          await audit(
            sp,
            live,
            "channel_accounts.connection.refresh_failed",
            "warning",
            FAILED_MESSAGE,
            { provider: "tiktok", code: "PROVIDER_DOWN" }
          );

          return ["inserted"];
        }
      );
      await refused(
        "write derivedConnections above the 50 the exchange derives",
        async (sp) => {
          await audit(
            sp,
            live,
            "channel_accounts.connection.exchange_completed",
            "info",
            COMPLETED_MESSAGE,
            { provider: "youtube", derivedConnections: 99 }
          );

          return ["inserted"];
        }
      );

      // sql/831 (Issue #1825, audit M-1): the state each action implies, the
      // whole matrix. The reviewed table is spelled out HERE, independently
      // of the policy text: a pair it admits is written (positive control), a
      // pair it does not is refused; the finding names the action.
      const STATE_MATRIX: Record<
        string,
        { severity: string; message: string; states: readonly string[] }
      > = {
        exchange_completed: {
          severity: "info",
          message: COMPLETED_MESSAGE,
          states: ["active", "revoked"]
        },
        exchange_failed: {
          severity: "warning",
          message:
            "A provider connection hand-off could not be exchanged; the person must authorise again.",
          states: ["failed"]
        },
        unclaimed_revoked: {
          severity: "warning",
          message:
            "A provider connection that no account claimed within 24 hours was revoked and its tokens erased.",
          states: ["revoked"]
        },
        unclaimed_revoke_failed: {
          severity: "warning",
          message:
            "An unclaimed provider connection could not be revoked; the next sweep retries it.",
          states: ["active", "expired"]
        },
        refresh_failed: {
          severity: "warning",
          message: FAILED_MESSAGE,
          states: ["active"]
        },
        reauthorisation_required: {
          severity: "warning",
          message: REAUTH_MESSAGE,
          states: ["expired"]
        }
      };
      const stateFixtures: Record<string, { id: string; provider: string }> = {
        pending: { id: facebookPending, provider: "facebook" },
        active: { id: live, provider: "youtube" },
        expired: { id: expiredConnection, provider: "instagram" },
        failed: { id: failed, provider: "facebook" },
        revoked: { id: revokedConnection, provider: "tiktok" }
      };

      for (const [action, rule] of Object.entries(STATE_MATRIX)) {
        for (const [state, fixture] of Object.entries(stateFixtures)) {
          const write = (sp: Bun.SQL) =>
            audit(
              sp,
              fixture.id,
              `channel_accounts.connection.${action}`,
              rule.severity,
              rule.message,
              { provider: fixture.provider }
            );

          if (rule.states.includes(state)) {
            try {
              await tx.savepoint((sp) => write(sp));
            } catch (error) {
              findings.push(
                `the token role cannot write a ${action} audit row for a ${state} connection (positive control: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`
              );
            }
          } else {
            await refused(
              `write a ${action} audit row for a connection in the wrong state (${state})`,
              async (sp) => {
                await write(sp);

                return ["inserted"];
              }
            );
          }
        }
      }

      // sql/900 (Issue #1839 item 2): the moment, the whole matrix again,
      // on connections whose `updated_at` is a week old. Every action that
      // moves a state is refused for its OWN state (the pair sql/831 admits);
      // `unclaimed_revoke_failed`, whose state did not move, is still written.
      for (const [action, rule] of Object.entries(STATE_MATRIX)) {
        for (const state of rule.states) {
          const fixture = agedConnections[state];

          if (fixture === undefined) continue;

          const write = (sp: Bun.SQL) =>
            audit(
              sp,
              fixture.id,
              `channel_accounts.connection.${action}`,
              rule.severity,
              rule.message,
              { provider: fixture.provider }
            );

          if (action === "unclaimed_revoke_failed") {
            try {
              await tx.savepoint((sp) => write(sp));
            } catch (error) {
              findings.push(
                `the token role cannot write a ${action} audit row for an aged ${state} connection (positive control: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`
              );
            }
          } else {
            await refused(
              `write a ${action} audit row for a ${state} connection this transaction did not write`,
              async (sp) => {
                await write(sp);

                return ["inserted"];
              }
            );
          }
        }
      }

      // sql/830 (Issue #1778, audit L1): the expiry of a live grant changes
      // only together with the refreshed access token. Neither attempt
      // moves the pointer, so only that clause can refuse it (the one-year
      // bound allows both).
      await refused(
        "lengthen the expiry of a live grant without a refresh",
        (sp) => sp`
          UPDATE awcms_channel_provider_connections
          SET expires_at = now() + interval '90 days',
              version = version + 1, updated_at = now()
          WHERE id = ${live} RETURNING id
        `
      );
      await refused(
        "clear the expiry of a live grant without a refresh",
        (sp) => sp`
          UPDATE awcms_channel_provider_connections
          SET expires_at = NULL, version = version + 1, updated_at = now()
          WHERE id = ${live} RETURNING id
        `
      );

      // Positive write controls: the legitimate statements still succeed.
      try {
        await tx.savepoint(async (sp) => {
          // A token this transaction stores is the only pointer target.
          const fresh = (
            (await sp`
              INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
              VALUES (${tenantA}, 'provider_access_token', ${ENVELOPE}, 'probe')
              RETURNING id
            `) as { id: string }[]
          )[0]!.id;

          const leased = (await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_lease_until = now() + interval '60 seconds',
                version = version + 1, updated_at = now()
            WHERE id = ${live} RETURNING id
          `) as unknown[];

          if (leased.length !== 1) throw new Error("lease not taken");

          await sp`DELETE FROM awcms_channel_secrets WHERE id = ${pendingCode}`;

          const activated = (await sp`
            UPDATE awcms_channel_provider_connections
            SET grant_state = 'active', access_secret_id = ${fresh},
                scope_list_hash = 'sha256:' || encode(sha256(''::bytea), 'hex'),
                version = version + 1, updated_at = now()
            WHERE id = ${pending} RETURNING pending_code_secret_id
          `) as { pending_code_secret_id: string | null }[];

          if (
            activated.length !== 1 ||
            activated[0]!.pending_code_secret_id !== null
          ) {
            throw new Error("activation refused");
          }
        });
      } catch (error) {
        findings.push(
          `the token role cannot make its legitimate writes (positive control: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`
        );
      }

      // sql/830: the audit rows of a refresh and of an exchange, as the jobs
      // write them, still succeed (the positive control of the L2 bounds).
      try {
        await tx.savepoint(async (sp) => {
          await audit(
            sp,
            live,
            "channel_accounts.connection.refresh_failed",
            "warning",
            FAILED_MESSAGE,
            { provider: "youtube", code: "PROVIDER_DOWN" }
          );
          await audit(
            sp,
            expiredConnection,
            "channel_accounts.connection.reauthorisation_required",
            "warning",
            REAUTH_MESSAGE,
            { provider: "instagram", code: "INVALID_GRANT" }
          );
          await audit(
            sp,
            live,
            "channel_accounts.connection.exchange_completed",
            "info",
            COMPLETED_MESSAGE,
            { provider: "youtube", derivedConnections: 50 }
          );
        });
      } catch (error) {
        findings.push(
          `the token role cannot write the audit rows of a refresh or an exchange (positive control: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`
        );
      }

      // sql/670: the refresh swap as `completeRefresh` writes it: the new
      // token stored, ONE statement that releases the lease, repoints and
      // deletes the old ciphertext. Its own savepoint, so a refused step is a
      // finding of its own rather than a hidden one.
      try {
        await tx.savepoint(async (sp) => {
          const fresh = await freshAccess(sp);

          await sp`
            UPDATE awcms_channel_provider_connections
            SET refresh_lease_until = now() + interval '30 seconds',
                version = version + 1, updated_at = now()
            WHERE id = ${live}
          `;

          const swapped = (await sp`
            WITH moved AS (
              UPDATE awcms_channel_provider_connections
              SET access_secret_id = ${fresh},
                  expires_at = now() + interval '1 hour',
                  refresh_lease_until = NULL, refresh_failure_count = 0,
                  version = version + 1, updated_at = now()
              WHERE id = ${live} AND grant_state = 'active'
                AND refresh_lease_until IS NOT NULL
              RETURNING 1
            ), erased AS (
              DELETE FROM awcms_channel_secrets
              WHERE id = ${liveAccess} AND EXISTS (SELECT 1 FROM moved)
              RETURNING id
            )
            SELECT (SELECT count(*)::int FROM moved) AS moved,
                   (SELECT count(*)::int FROM erased) AS erased
          `) as { moved: number; erased: number }[];

          if (swapped[0]?.moved !== 1 || swapped[0]?.erased !== 1) {
            throw new Error("swap did not move and erase");
          }

          const left = (await sp`
            SELECT id FROM awcms_channel_secrets WHERE id = ${liveAccess}
          `) as unknown[];

          if (left.length !== 0) throw new Error("old token survived the swap");
        });
      } catch (error) {
        findings.push(
          `the token role cannot complete a leased refresh swap (positive control: ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`
        );
      }

      throw new ProbeRollback("rollback");
    });
  } catch (error) {
    // tx-swallow-ok: this catch is OUTSIDE the transaction: `sql.begin` has
    // already rolled it back (the sentinel throw is how the probe always ends),
    // so nothing aborted is left open and nothing is committed.
    if (!(error instanceof ProbeRollback)) {
      return {
        ran: true,
        findings: [
          `the social token role probe could not run (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"}); its boundary is unproven`
        ]
      };
    }
  }

  return { ran: true, findings };
}
