/**
 * `security:readiness` pins of the retention purges that go through SECURITY
 * DEFINER functions (Issue #1397, sql/1610): for each table its owner role, the
 * exact rights of that role and the two functions. The check itself is
 * `findDefinerRetentionPurgeFindings` of `scripts/security-readiness.ts`.
 *
 * What the worker holds on these tables is not repeated here: the central
 * matrices already refuse any privilege beyond the reviewed ones.
 */
import type { DigestPinnedDefinerFunction } from "../security-readiness";

export const AUTH_PROVIDER_PURGER_ROLE = "awcms_auth_provider_purger";
export const TENANT_DOMAIN_PURGER_ROLE = "awcms_tenant_domain_purger";
export const MODULE_HEALTH_PURGER_ROLE = "awcms_module_health_purger";

/** sql/1610: every column the two provider functions read. */
export const AUTH_PROVIDER_PURGER_COLUMN_GRANTS = {
  awcms_auth_providers: { SELECT: ["deleted_at", "id", "tenant_id"] },
  awcms_external_identities: { SELECT: ["provider_id", "tenant_id"] },
  awcms_oidc_auth_requests: { SELECT: ["provider_id", "tenant_id"] }
} as const;

/** sql/1610: never the hostname, never the verification token. */
export const TENANT_DOMAIN_PURGER_COLUMN_GRANTS = {
  awcms_tenant_domains: { SELECT: ["deleted_at", "id", "tenant_id"] },
  awcms_engagement_source_domains: {
    SELECT: ["tenant_domain_id", "tenant_id"]
  }
} as const;

/** sql/1610: not the module, the status or the message of a check. */
export const MODULE_HEALTH_PURGER_COLUMN_GRANTS = {
  awcms_module_health_checks: { SELECT: ["checked_at", "id"] }
} as const;

export type DefinerPurgeBoundary = {
  /** The one table the role may delete from. */
  table: string;
  role: string;
  grants: Readonly<Record<string, { SELECT: readonly string[] }>>;
  /** The count function, then the purge function. */
  functions: readonly DigestPinnedDefinerFunction[];
};

/** The web login runs the dry run, and the job where no worker login exists. */
const EXECUTORS = ["awcms_worker", "awcms_app"];

function functions(
  role: string,
  table: string,
  tenantArguments: string,
  digests: { count: string; purge: string }
): readonly DigestPinnedDefinerFunction[] {
  const cutoff = `${tenantArguments}timestamp with time zone`;

  return [
    {
      signature: `${table}_retention_count(${cutoff})`,
      owner: role,
      executors: EXECUTORS,
      volatility: "s",
      returns: "integer",
      body: { sha256: digests.count }
    },
    {
      signature: `${table}_retention_purge(${cutoff},integer)`,
      owner: role,
      executors: EXECUTORS,
      volatility: "v",
      returns: "integer",
      body: { sha256: digests.purge }
    }
  ];
}

export const DEFINER_PURGE_BOUNDARIES: readonly DefinerPurgeBoundary[] = [
  {
    table: "awcms_auth_providers",
    role: AUTH_PROVIDER_PURGER_ROLE,
    grants: AUTH_PROVIDER_PURGER_COLUMN_GRANTS,
    functions: functions(
      AUTH_PROVIDER_PURGER_ROLE,
      "awcms_auth_providers",
      "uuid,",
      {
        count:
          "54bae630df3e2a51fcd642f34e940b947bb9885558c8ecd14de04303844e4fb1",
        purge:
          "7117c88b5f05ded3b0927e789b5b2ad9bed3fef2ffa1686e666a56eb9ec87f04"
      }
    )
  },
  {
    table: "awcms_tenant_domains",
    role: TENANT_DOMAIN_PURGER_ROLE,
    grants: TENANT_DOMAIN_PURGER_COLUMN_GRANTS,
    functions: functions(
      TENANT_DOMAIN_PURGER_ROLE,
      "awcms_tenant_domains",
      "uuid,",
      {
        count:
          "bf93e80eadfa32a89cca5af50fbaf1bb727d5190d19d3e20e167f27b55862da7",
        purge:
          "312e9bd3bce03db4a06d3ad1e65ec7ec5c5f4033aaeb53acc0ce06e610cd685d"
      }
    )
  },
  {
    table: "awcms_module_health_checks",
    role: MODULE_HEALTH_PURGER_ROLE,
    grants: MODULE_HEALTH_PURGER_COLUMN_GRANTS,
    functions: functions(
      MODULE_HEALTH_PURGER_ROLE,
      "awcms_module_health_checks",
      "",
      {
        count:
          "b1347d63cff55dc973893caf0dfcbdf44a98e8b98855f45c164fa4141b1fde76",
        purge:
          "3e469d2488f133bea097b5dd9f29b80a910806862956381d2d9806f0a3cbb52c"
      }
    )
  }
];
