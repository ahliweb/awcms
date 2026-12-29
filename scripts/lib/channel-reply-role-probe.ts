/**
 * The behavioural probe of the reply role `awcms_channel_reply` (sql/1005,
 * Issue #2333), used by `scripts/security-readiness.ts`. Inside ONE transaction
 * that is always rolled back it seeds a throwaway tenant with one token the
 * role must see and one token per condition it must not, assumes the role
 * (`SET LOCAL ROLE`) and requires that exactly the first is visible. Then it
 * reports a refused token (sql/1111): only the token it could see may end a
 * grant, only while it is the stored one, and never for another tenant.
 *
 * The exact expression pins say the policies are the reviewed ones; this probe
 * says they DO what the review assumed. A connection that cannot assume the
 * role skips it (`ran: false`), and the pins still apply.
 */

import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

class ProbeRollback extends Error {}

const PROBED_ROLE = "awcms_channel_reply";

export type ChannelReplyProbeResult = { ran: boolean; findings: string[] };

type Case = {
  name: string;
  provider?: string;
  kind?: string;
  status?: string;
  grantState?: string;
  expired?: boolean;
  deleted?: boolean;
  purpose?: string;
  /** What the connection was authorized for (sql/1110). */
  connectionPurpose?: "publishing" | "conversation";
  capability?: string;
  state?: string;
};

const HIDDEN: readonly Case[] = [
  { name: "a refresh token", purpose: "provider_refresh_token" },
  {
    name: "the token of a publishing connection",
    connectionPurpose: "publishing"
  },
  { name: "an expired grant", grantState: "expired" },
  { name: "a token past its expiry", expired: true },
  { name: "a degraded account", status: "degraded" },
  { name: "a deleted account", status: "deleted", deleted: true },
  { name: "an account whose reply is denied", state: "denied" },
  { name: "an account that may only publish", capability: "publish" },
  {
    name: "a provider with no reviewed ingress",
    provider: "threads",
    kind: "profile"
  },
  { name: "a kind that is no reply sender", provider: "instagram" }
];

/** One finding per broken expectation; `findings` is empty when the role behaves. */
export async function probeChannelReplyRole(
  sql: Bun.SQL
): Promise<ChannelReplyProbeResult> {
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
           OR pg_has_role(current_user, ${PROBED_ROLE}, 'MEMBER') AS can
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeChannelReplyRole", { ran: false, findings: [] });
  }

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const owner = crypto.randomUUID();
      const other = crypto.randomUUID();
      let sequence = 0;

      const accounts = new Map<string, string>();
      const seed = async (tenantId: string, input: Case): Promise<string> => {
        const provider = input.provider ?? "facebook";
        const granted = (input.state ?? "granted") === "granted";

        await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;

        const secret = (await tx`
          INSERT INTO awcms_channel_secrets
            (tenant_id, purpose, ciphertext, key_id)
          VALUES (${tenantId}, ${input.purpose ?? "provider_access_token"},
                  'v2:k1:AA:AA:AA', 'k1')
          RETURNING id
        `) as { id: string }[];
        const connection = (await tx`
          INSERT INTO awcms_channel_provider_connections
            (tenant_id, provider, auth_mode, grant_state, access_secret_id,
             purpose, expires_at)
          VALUES (${tenantId}, ${provider}, 'oauth2',
                  ${input.grantState ?? "active"}, ${secret[0]!.id},
                  ${input.connectionPurpose ?? "conversation"},
                  now() + ${input.expired ? -60 : 3600}::int
                          * interval '1 second')
          RETURNING id
        `) as { id: string }[];
        const account = (await tx`
          INSERT INTO awcms_channel_accounts
            (tenant_id, provider, account_kind, external_id, display_name,
             auth_mode, status, connection_id, deleted_at)
          VALUES (${tenantId}, ${provider}, ${input.kind ?? "page"},
                  ${`probe-${(sequence += 1)}`}, 'probe', 'oauth2',
                  ${input.status ?? "connected"}, ${connection[0]!.id},
                  ${input.deleted ? new Date() : null})
          RETURNING id
        `) as { id: string }[];

        await tx`
          INSERT INTO awcms_channel_account_capabilities
            (tenant_id, account_id, capability, state, evidence_kind,
             evidence_ref, matrix_version, verified_at)
          VALUES (${tenantId}, ${account[0]!.id},
                  ${input.capability ?? "reply"}, ${input.state ?? "granted"},
                  ${granted ? "app_review_reference" : null},
                  ${granted ? "probe" : null}, 1,
                  ${granted ? new Date() : null})
        `;

        accounts.set(secret[0]!.id, account[0]!.id);

        return secret[0]!.id;
      };

      for (const tenantId of [owner, other]) {
        const code = `reply-${tenantId.slice(0, 8)}`;

        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${tenantId}, ${code}, ${code})
        `;
      }

      const names = new Map<string, string>();
      const foreign = await seed(other, { name: "another tenant's token" });

      names.set(foreign, "another tenant's token");

      const allowed = await seed(owner, { name: "the reply token" });

      let publishing = "";

      for (const input of HIDDEN) {
        const secretId = await seed(owner, input);

        names.set(secretId, input.name);

        if (input.connectionPurpose === "publishing") publishing = secretId;
      }

      await tx.unsafe(`SET LOCAL ROLE ${PROBED_ROLE}`);

      const visible = (
        (await tx`SELECT id FROM awcms_channel_secrets`) as { id: string }[]
      ).map((row) => row.id);

      if (!visible.includes(allowed)) {
        findings.push(
          `${PROBED_ROLE} cannot see the token of a connected account whose reply is granted (sql/1005)`
        );
      }

      for (const id of visible) {
        if (id === allowed) continue;

        findings.push(
          `${PROBED_ROLE} can see ${names.get(id) ?? "a token it was not granted"} (sql/1005)`
        );
      }

      const report = async (accountOf: string, secretId: string) =>
        (
          (await tx`
            SELECT awcms_channel_report_reply_credential_rejected(
              ${owner}, ${accounts.get(accountOf)!}, ${secretId}) AS outcome
          `) as { outcome: string }[]
        )[0]!.outcome;
      const expectOutcome = async (
        what: string,
        accountOf: string,
        secretId: string,
        expected: string
      ) => {
        const outcome = await report(accountOf, secretId);

        if (outcome !== expected) {
          findings.push(
            `${PROBED_ROLE} reported ${what} and got ${outcome}, not ${expected} (sql/1111)`
          );
        }
      };

      await expectOutcome(
        "the token of another tenant",
        foreign,
        foreign,
        "NOT_FOUND"
      );
      await expectOutcome(
        "the token of a publishing connection",
        publishing,
        publishing,
        "NOT_FOUND"
      );
      await expectOutcome(
        "a token that is not the stored one",
        allowed,
        foreign,
        "STALE"
      );
      await expectOutcome("its own token", allowed, allowed, "ENDED");

      const left = (await tx`
        SELECT id FROM awcms_channel_secrets
      `) as { id: string }[];

      if (left.length > 0) {
        findings.push(
          `${PROBED_ROLE} still sees a token after its grant ended (sql/1111)`
        );
      }

      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) throw error;
  }

  return { ran: true, findings };
}
