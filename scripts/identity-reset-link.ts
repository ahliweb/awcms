/**
 * `bun run identity:reset-link --tenant=<tenant_code> --user=<tenant_user_id>`
 * (ADR-0209, Issue #2437).
 *
 * Prints a one-time password reset link for an account that has no working
 * mailbox, for example after `erasures:replay` took its password away. The link
 * is a secret: hand it to the person over a channel you trust, and do not keep
 * the output. It works once, for `AUTH_PASSWORD_RESET_TOKEN_TTL_MIN` minutes, and
 * ends every earlier link of the account. The audit log says that it was issued.
 *
 * Reads `DATABASE_URL` (as awcms_app) and `APP_URL`.
 */
import { getDatabaseClient } from "../src/lib/database/client";
import { withTenantOrThrow } from "../src/lib/database/tenant-context";
import { resolveDeclaredBaseUrl } from "../src/lib/http/site-origin";
import { safeErrorDetail } from "../src/lib/logging/error-sanitizer";
import { issueOperatorResetLink } from "../src/modules/identity-access/application/password-reset";
import { recordAuditEvent } from "../src/modules/logging/application/audit-log";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function main(argv: readonly string[]): Promise<number> {
  const values = new Map<string, string>();

  for (const arg of argv) {
    const match = /^--(tenant|user)=(.+)$/.exec(arg);

    if (!match || values.has(match[1]!)) {
      console.error(
        "usage: identity:reset-link --tenant=<tenant_code> --user=<tenant_user_id>"
      );
      return 1;
    }
    values.set(match[1]!, match[2]!);
  }

  const tenantCode = values.get("tenant");
  const tenantUserId = values.get("user") ?? "";

  if (!tenantCode || !UUID.test(tenantUserId)) {
    console.error(
      "--tenant=<tenant_code> and --user=<tenant_user_id> are both needed."
    );
    return 1;
  }

  // The default is a local address: the link would not work, and the earlier
  // links of the account would already be ended.
  if (!process.env.APP_URL?.trim()) {
    console.error("APP_URL is not set: the link needs the public address.");
    return 1;
  }

  const sql = getDatabaseClient();
  const [tenant] = (await sql`
    SELECT id FROM awcms_tenants WHERE tenant_code = ${tenantCode}
  `) as { id: string }[];
  const tokenTtlMinutes = Number(
    process.env.AUTH_PASSWORD_RESET_TOKEN_TTL_MIN ?? 30
  );

  const link =
    tenant &&
    (await withTenantOrThrow(sql, tenant.id, async (tx) => {
      const issued = await issueOperatorResetLink(
        tx,
        tenant.id,
        tenantUserId,
        new Date(),
        {
          tokenTtlMinutes,
          resetUrlBase: `${resolveDeclaredBaseUrl()}/reset-password`
        }
      );

      if (!issued) return null;

      await recordAuditEvent(tx, {
        tenantId: tenant.id,
        moduleKey: "identity_access",
        action: "password_reset_link_issued",
        resourceType: "identity",
        resourceId: issued.identityId,
        severity: "critical",
        message: "An operator issued a password reset link on the server.",
        attributes: { tenantUserId, expiresInMinutes: tokenTtlMinutes },
        correlationId: crypto.randomUUID()
      });

      return issued.resetUrl;
    }));

  if (!link) {
    console.error(
      "no link was issued: the tenant or the account is unknown or not active, or the tenant does not let it sign in with a password."
    );
    return 1;
  }

  console.log(`valid once, for ${tokenTtlMinutes} minutes:`);
  console.log(link);
  return 0;
}

let code = 1;

try {
  code = await main(process.argv.slice(2));
} catch (error) {
  console.error(`identity:reset-link failed: ${safeErrorDetail(error)}`);
}

process.exit(code);
