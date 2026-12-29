/**
 * `CommissionSubjectScope`: how the export of one person's data (`data_lifecycle`)
 * asks whether the caller may see that person's commission. The answer belongs to
 * `hr_commission`, whose lists follow the same rule
 * (`hr-commission/application/commission-scope.ts`), so there is one copy of it.
 *
 * It answers for the whole person: all of the rows, or none. It only narrows what
 * the caller's permission already allows; asking it never grants anything, and the
 * consumer writes the refusal to the decision log.
 */
export type CommissionSubjectScopeCaller = {
  tx: Bun.SQL;
  tenantId: string;
  tenantUserId: string;
  tokenHash: string;
  now: Date;
  clientIp?: string;
};

/** The permission the caller is using. */
export type CommissionSubjectScopeGuard = {
  moduleKey: string;
  activityCode: string;
  action: string;
};

/** `profileId` is null when the subject has no profile: covered for a tenant-wide caller only. */
export type CommissionSubjectScope = (
  caller: CommissionSubjectScopeCaller,
  guard: CommissionSubjectScopeGuard,
  profileId: string | null
) => Promise<boolean>;
