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
  awcms_oidc_auth_requests: { SELECT: ["provider_id", "tenant_id"] },
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"]
  }
} as const;

/** sql/1610: never the hostname, never the verification token. */
export const TENANT_DOMAIN_PURGER_COLUMN_GRANTS = {
  awcms_tenant_domains: { SELECT: ["deleted_at", "id", "tenant_id"] },
  awcms_engagement_source_domains: {
    SELECT: ["tenant_domain_id", "tenant_id"]
  },
  awcms_data_lifecycle_legal_holds: {
    SELECT: ["descriptor_key", "status", "tenant_id"]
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
          "1eaa01d5605a40bbabad38c227fb415eb2f1cf3679e521d9a59b2d299ae2a0d3",
        purge:
          "8da0db937d313bed2d7bd4583d2a26061a017bcaa8a1451825d574e19c33dbbe"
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
          "ed9101f9afd832fc1ac5b87f1ef3694132d7772e628a06ace6dc28c7bc0d09a8",
        purge:
          "4b6be008a2e7dc5a92cc3d4d136fdd1c496761c189a9ddb03b3834b272ad3658"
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
          "22ae642f1dbcb63235330ba264a92c74aa8495a0f6907b4ed81eb92117abc1d2",
        purge:
          "68100321393ee645813d4377ab3668470b424214bcc42ace16bb99f6dc1fdca8"
      }
    )
  }
];
