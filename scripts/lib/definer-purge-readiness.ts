/**
 * `security:readiness` pins of the retention purges that go through SECURITY
 * DEFINER functions (Issue #1397, sql/1610, sql/1620 and sql/1630): for each table its
 * owner role, the exact rights of that role and its functions. The check is
 * `findDefinerRetentionPurgeFindings` of `scripts/security-readiness.ts`.
 *
 * What the worker holds on these tables is not repeated here: the central
 * matrices already refuse any privilege beyond the reviewed ones.
 */
import type { DigestPinnedDefinerFunction } from "../security-readiness";

export const AUTH_PROVIDER_PURGER_ROLE = "awcms_auth_provider_purger";
export const TENANT_DOMAIN_PURGER_ROLE = "awcms_tenant_domain_purger";
export const MODULE_HEALTH_PURGER_ROLE = "awcms_module_health_purger";

/** sql/1610, sql/1620 and sql/1630: every column the provider functions read. */
export const AUTH_PROVIDER_PURGER_COLUMN_GRANTS = {
  awcms_auth_providers: { SELECT: ["deleted_at", "id", "tenant_id"] },
  awcms_external_identities: {
    SELECT: ["id", "identity_id", "provider_id", "tenant_id"]
  },
  awcms_oidc_auth_requests: { SELECT: ["provider_id", "tenant_id"] },
  // Who a link belongs to, and whether that person is restricted. No address,
  // no subject, no note.
  awcms_identities: { SELECT: ["id", "profile_id", "tenant_id"] },
  awcms_processing_restrictions: {
    SELECT: ["profile_id", "status", "tenant_id"]
  },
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
  /** The table of the descriptor. */
  table: string;
  role: string;
  grants: Readonly<Record<string, { SELECT: readonly string[] }>>;
  /** Every table the role may delete from. */
  deletes: readonly string[];
  /** The count function, the purge function, then the extra counts. */
  functions: readonly DigestPinnedDefinerFunction[];
};

/** The web login runs the dry run, and the job where no worker login exists. */
const EXECUTORS = ["awcms_worker", "awcms_app"];

function functions(
  role: string,
  table: string,
  tenantArguments: string,
  digests: {
    count: string;
    purge: string;
    heldCount?: string;
    linkedCount?: string;
  }
): readonly DigestPinnedDefinerFunction[] {
  const cutoff = `${tenantArguments}timestamp with time zone`;
  const pin = (
    suffix: string,
    argumentTypes: string,
    volatility: "s" | "v",
    sha256: string
  ): DigestPinnedDefinerFunction => ({
    signature: `${table}_retention_${suffix}(${argumentTypes})`,
    owner: role,
    executors: EXECUTORS,
    volatility,
    returns: "integer",
    body: { sha256 }
  });

  return [
    pin("count", cutoff, "s", digests.count),
    pin("purge", `${cutoff},integer`, "v", digests.purge),
    ...(digests.heldCount
      ? [pin("held_count", cutoff, "s", digests.heldCount)]
      : []),
    ...(digests.linkedCount
      ? [pin("linked_count", cutoff, "s", digests.linkedCount)]
      : [])
  ];
}

export const DEFINER_PURGE_BOUNDARIES: readonly DefinerPurgeBoundary[] = [
  {
    table: "awcms_auth_providers",
    role: AUTH_PROVIDER_PURGER_ROLE,
    grants: AUTH_PROVIDER_PURGER_COLUMN_GRANTS,
    deletes: ["awcms_auth_providers", "awcms_external_identities"],
    functions: functions(
      AUTH_PROVIDER_PURGER_ROLE,
      "awcms_auth_providers",
      "uuid,",
      {
        count:
          "75cdacb09eb77efe0629dbdcf0ae3a3953b855c6aa668bfd40df16110b30f67c",
        purge:
          "e075831e1794853dcc4427fecc8e61c191ac9c9e5ae00464d1de9998e39a4d5f",
        heldCount:
          "5463fb40cc7f1eafbe0e5d0f6492604b6355f3b8e0f457232f661234ef78fa73",
        linkedCount:
          "7f985a3a03c237a2b481d4ccae236a06e4c4410c81568490ce87f03cc158c3bc"
      }
    )
  },
  {
    table: "awcms_tenant_domains",
    role: TENANT_DOMAIN_PURGER_ROLE,
    grants: TENANT_DOMAIN_PURGER_COLUMN_GRANTS,
    deletes: ["awcms_tenant_domains"],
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
    deletes: ["awcms_module_health_checks"],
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
