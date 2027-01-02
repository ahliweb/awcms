/**
 * HR Payroll module descriptor (Issue #957, ADR-0132 phase 3).
 *
 * Payslips (Issue #961): the database derives one per employment when a run is
 * finalized and releases it when the payment is recorded; the employee it pays reads
 * their own, operators read totals, and a correction is an appended note.
 * The segregation-of-duties mode of a tenant, compensation versions, the payroll
 * calendar, deduction types, pay rule sets and versions, payout accounts (Issue #959),
 * and runs with their lines. A run is created, cancelled, approved, finalized, paid and
 * reversed here (Issue #960). A regular run is calculated from the approved pay and the
 * published rules, with findings for what is not settled; a reversal from the lines it
 * negates. Nothing calculates an off-cycle run. `README.md` is the map of the code.
 *
 * ## It is switched off
 *
 * Every permission of this module is refused at the authorization chokepoint
 * until the deployment records that the DPIA and its addendum were adopted
 * (Issue #1449, `_shared/payroll-dpia-addendum-gate.ts`). A tenant without a row in
 * `awcms_tenant_modules` counts as enabled, so the module state alone is not that
 * switch. The module therefore declares no job and publishes and consumes no
 * event: those would run without passing the chokepoint
 * (`tests/hr-payroll-module-contract.test.ts`).
 *
 * ## Dependencies
 *
 * `tenant_admin`, `identity_access` (is the caller limited to an office?) and
 * `hr_workforce` (the employment a version belongs to).
 */
import {
  defineModule,
  type HighVolumeTableDescriptor,
  type SoDRuleDescriptor
} from "../_shared/module-contract";
import { FINANCIAL_RECORD_WINDOW } from "../_shared/financial-record-retention";
import { HR_PAYROLL_MODULE_KEY } from "./domain/hr-payroll-permissions";

/** 100 years: no ceiling counted from the row would be right. */
const NO_CEILING_FROM_THE_ROW_DAYS = 36500;

const COMPENSATION = "awcms_hr_compensation";
const PAYOUT_ACCOUNTS = "awcms_hr_payout_accounts";
const RUNS = "awcms_hr_payroll_runs";
const RUN_LINES = "awcms_hr_payroll_run_lines";
const RUN_EVENTS = "awcms_hr_payroll_run_events";
const RUN_CALCULATIONS = "awcms_hr_payroll_run_calculations";
const RUN_FINDINGS = "awcms_hr_payroll_run_findings";
const DEDUCTION_TYPES = "awcms_hr_payroll_deduction_types";
const RECOVERY_APPROVALS = "awcms_hr_payroll_recovery_approvals";
const RULE_SETS = "awcms_hr_pay_rule_sets";
const RULE_VERSIONS = "awcms_hr_pay_rule_versions";
const RULE_RETIREMENTS = "awcms_hr_pay_rule_set_retirements";
const CALCULATION_SETTINGS = "awcms_hr_pay_calculation_settings";
const RULE_PUBLICATIONS = "awcms_hr_payroll_rule_publications";
const RULE_RUN_DECISIONS = "awcms_hr_payroll_rule_run_decisions";
const PAYSLIPS = "awcms_hr_payslips";
const PAYSLIP_NOTES = "awcms_hr_payslip_notes";

const PRIVILEGE_REASON =
  "sql/1151: a payroll row is written and moved forward by its triggers, never deleted; awcms_app holds no DELETE and awcms_worker holds nothing.";

const DEDUCTION_TYPE_PRIVILEGE_REASON =
  "sql/1153: a deduction type moves forward by its triggers and is never deleted; awcms_app holds no DELETE and awcms_worker holds nothing.";

const PAYOUT_PRIVILEGE_REASON =
  "sql/1391, sql/1600: an account moves forward by its trigger and is retired; awcms_app holds no DELETE and awcms_worker holds nothing. Only the purge function of sql/1600 deletes a retired account that never paid anybody.";

const RULE_PRIVILEGE_REASON =
  "sql/1240, sql/1381: a set is written once and a version only moves forward by its triggers, which also hold the columns; nothing is deleted, and awcms_worker holds nothing.";

const RULE_PUBLICATION_PRIVILEGE_REASON =
  "sql/1381: an append-only record, and inserting it publishes a version; awcms_app reads and inserts, its triggers refuse the rest, and awcms_worker holds nothing.";

const RUN_PRIVILEGE_REASON =
  "sql/1153, sql/1400: a run is born a draft and moves forward by its triggers, which also hold the columns; it is never deleted, and awcms_worker holds nothing.";

const RUN_LINE_PRIVILEGE_REASON =
  "sql/1153, sql/1460, sql/1530: a line is written by the calculation of its run and held by its trigger, which lets an UPDATE only mark it as removed; nothing is deleted and awcms_worker holds nothing.";

const CALCULATION_PRIVILEGE_REASON =
  "sql/1530: the record of a calculation and its findings are append-only; awcms_app reads and inserts, awcms_worker holds nothing.";

const PAYSLIP_PRIVILEGE_REASON =
  "sql/2000: a payslip is derived by a trigger of the runs and its guard lets an UPDATE stamp only its release and acknowledgement; awcms_app holds no DELETE and awcms_worker holds nothing.";

const PAYSLIP_NOTE_PRIVILEGE_REASON =
  "sql/2000: a correction note is append-only; awcms_app reads and inserts, awcms_worker holds nothing.";

const SCREEN_REASON =
  "API only (Issue #957): payroll is switched off until the DPIA addendum is approved, and its screens come with a later slice of Issue #960";

/** A `delegated` descriptor for a table nothing purges. */
function retained(input: {
  key: string;
  tableName: string;
  why: string;
  deletionWhy: string;
  retentionClass: "financial_tax" | "system_event";
  personal: boolean;
  /** Its period starts at a later event than the row, so no ceiling is counted from it. */
  noCeiling?: true;
  indexColumns: string[];
  cursorColumn?: string;
}): HighVolumeTableDescriptor {
  return {
    key: input.key,
    tableName: input.tableName,
    ownerModuleKey: HR_PAYROLL_MODULE_KEY,
    scope: "tenant",
    cursorColumn: input.cursorColumn ?? "created_at",
    retentionClass: input.retentionClass,
    ...(input.retentionClass === "financial_tax"
      ? FINANCIAL_RECORD_WINDOW
      : {
          retentionMinDays: 2555,
          retentionMaxDays: 3650,
          defaultRetentionDays: 3650
        }),
    // The period may start at the end of an employment, or run as long as a run.
    ...(input.personal || input.noCeiling
      ? { retentionMaxDays: NO_CEILING_FROM_THE_ROW_DAYS }
      : {}),
    partition: { eligible: false, rationale: input.why },
    archive: {
      archivable: false,
      rationale:
        "No archive step exists: an archive file would be a second copy of payroll data outside its own access control."
    },
    deletion: {
      mode: "status_transition_then_purge",
      rationale: input.deletionWhy
    },
    legalHold: {
      applicable: input.personal,
      precedence: input.personal ? "overrides_retention" : "not_applicable"
    },
    requiredIndexes: [
      {
        columns: input.indexColumns,
        purpose:
          "Serves the listing of the table (sql/1151, sql/1153, sql/1381, sql/1391); nothing scans it by age."
      }
    ],
    batchLimit: 5000,
    backupRestoreNotes:
      "Included in ordinary full-database backup/restore. HR history, attendance and payroll must come back from the same point in time (docs/awcms/hr-payroll.md section 14).",
    executionMode: "delegated",
    existingAdopter: {
      purgeFunctionRef:
        "none — a purge has to compute each record's own period (ADR-0201); it needs an issue of its own",
      description:
        "Nothing purges this table today; the descriptor answers the retention question on the record. The worker may not read the table, so it is reported as not counted (PAYROLL_NOT_COUNTED_DELEGATED_TABLES)."
    }
  };
}

/** One role-level rule: no person holds both permissions, in either mode. */
function conflict(
  name: string,
  severity: "critical" | "high",
  description: string,
  conflictingPermissionKeys: [string, string]
): SoDRuleDescriptor {
  return {
    ruleKey: `hr_payroll.${name}`,
    ownerModuleKey: HR_PAYROLL_MODULE_KEY,
    description,
    conflictingPermissionKeys,
    scopeApplicability: "global_within_tenant",
    severity,
    exceptionPolicy: { allowed: false }
  };
}

const POLICY_CONFLICT =
  "Whoever sets the segregation-of-duties mode must not hold a duty the mode separates, or one person could relax the rule and use it.";
const SALARY_CONFLICT =
  "Whoever can change a salary must not approve the run that pays it.";

export const hrPayrollModule = defineModule({
  key: HR_PAYROLL_MODULE_KEY,
  name: "HR Payroll",
  version: "0.8.0",
  // `experimental` while it has no admin screen (ADR-0021 criterion 1).
  status: "experimental",
  // Follows the hr_* modules it builds on (Issue #1465).
  registerAfter: "hr_commission",
  handlesPayrollData: true,
  description:
    "Payroll foundation (Issue #957, ADR-0132 phase 3): the segregation-of-duties mode of a tenant (strict unless the tenant relaxed it, ADR-0136), compensation versions (who proposes never approves, and nobody proposes or decides their own pay, also under another login) and the payroll calendar (monthly keys, no overlap, a locked period is closed, a mistyped open one can be voided). A support session and a machine credential are refused on every route. The database holds these rules in triggers and constraints; the handlers only answer with the right status. Amounts are decimal strings, appear in one route only and never in an audit row, and every read of compensation is audited. Deduction types carry the legal ground the tenant wrote; one person drafts and another publishes. A run is created as an empty draft, cancelled, approved, finalized and recorded as paid, a reversal is requested, calculated from the run it undoes and finalized, and a period is locked (Issue #960); each step names the calculation it read where one exists, and paying records a fact and moves no money. A regular run is calculated from the approved pay and the published rules: base pay prorated by calendar days, then the rules, and a finding instead of a line wherever something is not settled; a run with a finding is not approved. Nothing calculates an off-cycle run. The database holds the segregation of duties, the binding of an approval to one calculation, the freeze after it, and the reversal of a run with the recovery of what was overpaid. A caller confined to a business scope reads no pay. Payout accounts hold the bank or wallet account of an employment: the number is stored encrypted, with a keyed hash and a mask, one person adds it and another approves it, never the person who is paid, and one number is shown in clear only through its own permission, with a step-up, a limit and an audit row (Issue #959, ADR-0137). Nothing is paid to them yet. A retired account that never paid anybody is deleted 180 days after it was retired, by a scheduled job that asks the same addendum gate and does nothing while it is closed. Refused for every caller until the deployment records an approved DPIA addendum (Issue #1449). Pay rule sets and versions are in the database, effective-dated, published by a second person and immutable from then on, with an engine that selects a version and computes one amount. A publication names the revision that was read and one decision, with a reason, for every affected run that is finalized by then; the database compares the two under the lock of a finalization. A decision is a record and starts no reversal, and a run finalized later is not covered yet (Issue #960). A run line can record the published version it used, and publishing writes a digest of the terms that is checked then. A set declares whether its earning counts in the gross and the taxable base, or which of the two its rules are computed from; the tenant states the same for base pay and the unit a prorated amount is rounded to; a set is retired from a date by two people (Issue #960). The calculation reads them and stores what it used with the run. A payslip is derived by the database for each employment when a run is finalized, is immutable, and is released to its employee when the payment is recorded (Issue #961): the employee reads their own with every component, operators read totals through audited routes, a correction is a note appended to it, and no amount reaches a notification, event or audit row. Payments are later. The platform ships no rates: the employer checks and publishes every rule and stays responsible for it.",
  dependencies: ["tenant_admin", "identity_access", "hr_workforce"],
  /**
   * ADR-0203: calculating, approving, finalizing and recording the payment of a run ask
   * whether the processing of a person in it is restricted.
   */
  capabilities: {
    consumes: [
      { capability: "processing_restriction", providedBy: "data_lifecycle" }
    ]
  },
  type: "domain",
  api: {
    openApiPath: "openapi/modules/hr-payroll.openapi.yaml",
    basePath: "/api/v1/hr-payroll"
  },
  permissions: [
    {
      activityCode: "compensation",
      action: "read",
      description:
        "Read the pay of employments (amounts are personal; every read is audited)"
    },
    {
      activityCode: "compensation",
      action: "create",
      description:
        "Propose a compensation version for an employment, never for your own"
    },
    {
      activityCode: "compensation",
      action: "approve",
      requiresMfaEnrolment: true,
      description:
        "Approve or reject a proposed compensation version; the proposer cannot approve and nobody decides their own pay — audited, high-risk"
    },
    {
      activityCode: "payout_accounts",
      action: "read",
      description: "Read payout accounts with the account number masked"
    },
    {
      activityCode: "payout_accounts",
      action: "update",
      description:
        "Add or retire the payout account of an employment, never of your own, and move stored accounts to a new key"
    },
    {
      activityCode: "payout_accounts",
      action: "approve",
      requiresMfaEnrolment: true,
      description:
        "Approve a payout account somebody else added; nobody approves their own account — audited, high-risk"
    },
    {
      activityCode: "payout_accounts",
      action: "reveal",
      requiresMfaEnrolment: true,
      description:
        "Reveal one payout account number in clear — audited, high-risk"
    },
    {
      activityCode: "periods",
      action: "read",
      description: "Read payroll periods (dates and status)"
    },
    {
      activityCode: "periods",
      action: "create",
      description:
        "Create a payroll period, or void a mistyped one while it is open"
    },
    {
      activityCode: "periods",
      action: "lock",
      description:
        "Lock a payroll period for good once it has ended and its runs are closed — audited as critical, high-risk"
    },
    {
      activityCode: "runs",
      action: "read",
      description:
        "Read payroll runs: state, counts and totals, no person (audited)"
    },
    {
      activityCode: "runs",
      action: "create",
      description: "Create an empty draft payroll run in an open period"
    },
    {
      activityCode: "runs",
      action: "cancel",
      description:
        "Cancel a payroll run that is not finalized, with a reason code — audited, high-risk"
    },
    {
      activityCode: "runs",
      action: "calculate",
      description:
        "Calculate a draft or calculated regular payroll run, or the reversal of a run that somebody else requested — audited, high-risk"
    },
    {
      activityCode: "runs",
      action: "approve",
      requiresMfaEnrolment: true,
      description:
        "Approve a calculated payroll run that somebody else prepared — audited, high-risk"
    },
    {
      activityCode: "runs",
      action: "finalise",
      requiresMfaEnrolment: true,
      description:
        "Finalize an approved payroll run or reversal — audited, high-risk"
    },
    {
      activityCode: "runs",
      action: "pay",
      requiresMfaEnrolment: true,
      description:
        "Record that a finalized payroll run was paid; no money is moved — audited, high-risk"
    },
    {
      activityCode: "runs",
      action: "reverse",
      requiresMfaEnrolment: true,
      description:
        "Request the reversal of a finalized or paid payroll run — audited as critical, high-risk"
    },
    {
      activityCode: "run_lines",
      action: "read",
      description:
        "Read the lines of a payroll run: the pay of each employee (audited)"
    },
    {
      activityCode: "payslips",
      action: "read",
      description: "Read the payslips of employees: totals and notes (audited)"
    },
    {
      activityCode: "payslips",
      action: "export",
      requiresMfaEnrolment: true,
      description:
        "Export the payslip totals of a payroll run — audited, high-risk"
    },
    {
      activityCode: "payslip_notes",
      action: "create",
      description:
        "Append a correction note to a released payslip, never to your own — audited"
    },
    {
      activityCode: "payslip_acknowledgements",
      action: "create",
      description: "Acknowledge your own released payslip"
    },
    {
      activityCode: "deduction_types",
      action: "read",
      description: "Read the deduction types with their legal ground"
    },
    {
      activityCode: "deduction_types",
      action: "create",
      description: "Draft a deduction type with its legal ground and evidence"
    },
    {
      activityCode: "deduction_types",
      action: "publish",
      requiresMfaEnrolment: true,
      description:
        "Publish a deduction type somebody else drafted, or withdraw one"
    },
    {
      activityCode: "rules",
      action: "read",
      description:
        "Read the pay rule sets and versions with their terms and citations"
    },
    {
      activityCode: "rules",
      action: "create",
      description: "Create a pay rule set, and draft or edit a version of one"
    },
    {
      activityCode: "rules",
      action: "publish",
      requiresMfaEnrolment: true,
      description:
        "Publish a pay rule version somebody else drafted, with a decision on every affected run finalized by then — audited, high-risk"
    },
    {
      activityCode: "rules",
      action: "retire",
      requiresMfaEnrolment: true,
      description:
        "Propose, withdraw or confirm the dated retirement of a pay rule set — audited, high-risk"
    },
    {
      activityCode: "sod_policy",
      action: "read",
      description: "Read the payroll segregation-of-duties mode of the tenant"
    },
    {
      activityCode: "sod_policy",
      action: "configure",
      requiresMfaEnrolment: true,
      description:
        "Change the payroll segregation-of-duties mode of the tenant (strict or relaxed) — audited as critical, high-risk"
    }
  ],
  screensPending: [
    { permission: "hr_payroll.compensation.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.compensation.create", reason: SCREEN_REASON },
    { permission: "hr_payroll.compensation.approve", reason: SCREEN_REASON },
    { permission: "hr_payroll.payout_accounts.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.payout_accounts.update", reason: SCREEN_REASON },
    { permission: "hr_payroll.payout_accounts.approve", reason: SCREEN_REASON },
    { permission: "hr_payroll.payout_accounts.reveal", reason: SCREEN_REASON },
    { permission: "hr_payroll.periods.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.periods.create", reason: SCREEN_REASON },
    { permission: "hr_payroll.periods.lock", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.create", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.cancel", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.calculate", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.approve", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.finalise", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.pay", reason: SCREEN_REASON },
    { permission: "hr_payroll.runs.reverse", reason: SCREEN_REASON },
    { permission: "hr_payroll.run_lines.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.payslips.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.payslips.export", reason: SCREEN_REASON },
    { permission: "hr_payroll.payslip_notes.create", reason: SCREEN_REASON },
    {
      permission: "hr_payroll.payslip_acknowledgements.create",
      reason: SCREEN_REASON
    },
    { permission: "hr_payroll.deduction_types.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.deduction_types.create", reason: SCREEN_REASON },
    { permission: "hr_payroll.deduction_types.publish", reason: SCREEN_REASON },
    { permission: "hr_payroll.rules.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.rules.create", reason: SCREEN_REASON },
    { permission: "hr_payroll.rules.publish", reason: SCREEN_REASON },
    { permission: "hr_payroll.rules.retire", reason: SCREEN_REASON },
    { permission: "hr_payroll.sod_policy.read", reason: SCREEN_REASON },
    { permission: "hr_payroll.sod_policy.configure", reason: SCREEN_REASON }
  ],
  migrationSettings: [
    {
      name: "awcms.hr_payroll.actor_user_id",
      reason:
        "sql/1151, sql/1153, sql/1154, sql/1240, sql/1381, sql/1391, sql/1510, sql/2000: names the person who acts, so that the triggers write the actor stamps and compare persons; set transaction-local by hr-payroll-actor.ts and refused when it is missing."
    }
  ],
  // Netting approvals are in RETIRED_TENANT_TABLE_PRIVILEGES until a later slice of Issue
  // #960 writes them, and the events of a run too, because only its trigger writes
  // them: a descriptor may only name a table that code of its module writes. The
  // decisions of a publication stay there, because only a trigger writes them.
  expectedPrivileges: [
    {
      table: "awcms_hr_payroll_settings",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: PRIVILEGE_REASON
    },
    {
      table: COMPENSATION,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: PRIVILEGE_REASON
    },
    {
      table: "awcms_hr_payroll_periods",
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: PRIVILEGE_REASON
    },
    {
      table: DEDUCTION_TYPES,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: DEDUCTION_TYPE_PRIVILEGE_REASON
    },
    {
      table: RULE_SETS,
      appMay: ["SELECT", "INSERT"],
      reason: RULE_PRIVILEGE_REASON
    },
    {
      table: RULE_VERSIONS,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: RULE_PRIVILEGE_REASON
    },
    {
      table: RULE_RETIREMENTS,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: RULE_PRIVILEGE_REASON
    },
    {
      table: CALCULATION_SETTINGS,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: RULE_PRIVILEGE_REASON
    },
    {
      table: RULE_PUBLICATIONS,
      appMay: ["SELECT", "INSERT"],
      reason: RULE_PUBLICATION_PRIVILEGE_REASON
    },
    {
      table: PAYOUT_ACCOUNTS,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: PAYOUT_PRIVILEGE_REASON
    },
    {
      table: RUNS,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: RUN_PRIVILEGE_REASON
    },
    {
      table: RUN_LINES,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: RUN_LINE_PRIVILEGE_REASON
    },
    {
      table: RUN_CALCULATIONS,
      appMay: ["SELECT", "INSERT"],
      reason: CALCULATION_PRIVILEGE_REASON
    },
    {
      table: RUN_FINDINGS,
      appMay: ["SELECT", "INSERT"],
      reason: CALCULATION_PRIVILEGE_REASON
    },
    {
      table: PAYSLIPS,
      appMay: ["SELECT", "INSERT", "UPDATE"],
      reason: PAYSLIP_PRIVILEGE_REASON
    },
    {
      table: PAYSLIP_NOTES,
      appMay: ["SELECT", "INSERT"],
      reason: PAYSLIP_NOTE_PRIVILEGE_REASON
    }
  ],
  // docs/awcms/hr-payroll.md section 7.5.
  jobs: [
    {
      command: "bun run hr-payroll:payout-accounts:purge",
      schedule: {
        mode: "cron",
        expression: "50 4 * * *",
        backlog: "review-before-first-run",
        backlogNote:
          "The clock is the account's own retired_at, so every account retired 180 days or longer ago that never paid anybody is due on the first pass and is deleted at once and irreversibly. Read --dry-run per tenant first."
      },
      purpose:
        "Deletes the retired payout accounts that never paid anybody, 180 days after they were retired (Issue #959, owner decision of 31 December 2026): a proposal nobody approved, or an account in force for which no payroll run of the employment could have used it. An account that paid, or might have, is kept. A legal hold on the tenant or on an hr_payroll descriptor pauses the tenant; a processing restriction on the person keeps that person's rows.",
      recommendedSchedule:
        "Daily via cron/systemd timer. Run with --dry-run first. A count of 0 can also mean that a legal hold or a restriction holds the rows.",
      environmentNotes:
        "Database-only. Asks the DPIA addendum gate first (HR_PAYROLL_DPIA_*) and does nothing while payroll is switched off. The work happens inside awcms_hr_payroll_purge_retired_payout_accounts (sql/1600), which awcms_worker may execute while it holds nothing on the table; the DELETE trigger refuses any row the function would keep. Once the gate is open it visits every tenant, whether the tenant has the module on or off.",
      safeInOfflineLan: true
    }
  ],
  sodRules: [
    conflict(
      "calculate_approve",
      "critical",
      "Whoever calculates a payroll run must not approve it.",
      ["hr_payroll.runs.calculate", "hr_payroll.runs.approve"]
    ),
    conflict(
      "approve_pay",
      "critical",
      "Whoever approves a payroll run must not pay it.",
      ["hr_payroll.runs.approve", "hr_payroll.runs.pay"]
    ),
    conflict("propose_salary_approve_run", "critical", SALARY_CONFLICT, [
      "hr_payroll.compensation.create",
      "hr_payroll.runs.approve"
    ]),
    conflict("approve_salary_approve_run", "critical", SALARY_CONFLICT, [
      "hr_payroll.compensation.approve",
      "hr_payroll.runs.approve"
    ]),
    conflict(
      "publish_rules_approve_run",
      "high",
      "Whoever publishes payroll rules must not approve the run that uses them.",
      ["hr_payroll.rules.publish", "hr_payroll.runs.approve"]
    ),
    conflict(
      "retire_rules_approve_run",
      "high",
      "Whoever retires payroll rules must not approve the run they no longer apply to.",
      ["hr_payroll.rules.retire", "hr_payroll.runs.approve"]
    ),
    conflict(
      "reverse_pay",
      "high",
      "Whoever reverses a payroll run must not pay one.",
      ["hr_payroll.runs.reverse", "hr_payroll.runs.pay"]
    ),
    conflict("configure_mode_calculate", "critical", POLICY_CONFLICT, [
      "hr_payroll.sod_policy.configure",
      "hr_payroll.runs.calculate"
    ]),
    conflict("configure_mode_approve", "critical", POLICY_CONFLICT, [
      "hr_payroll.sod_policy.configure",
      "hr_payroll.runs.approve"
    ]),
    conflict("configure_mode_finalize", "critical", POLICY_CONFLICT, [
      "hr_payroll.sod_policy.configure",
      "hr_payroll.runs.finalise"
    ]),
    conflict("configure_mode_pay", "critical", POLICY_CONFLICT, [
      "hr_payroll.sod_policy.configure",
      "hr_payroll.runs.pay"
    ])
  ],
  dataLifecycle: [
    retained({
      key: "hr_payroll.compensation",
      tableName: COMPENSATION,
      retentionClass: "financial_tax",
      personal: true,
      why: "A few versions per employment; low volume.",
      deletionWhy:
        "A version is the ground of every payslip computed from it. It is decided once and never edited or deleted; a purge follows only after the period of the employment and of the runs that used it.",
      indexColumns: ["tenant_id", "proposed_at", "id"],
      cursorColumn: "proposed_at"
    }),
    {
      ...retained({
        key: "hr_payroll.payout_accounts",
        tableName: PAYOUT_ACCOUNTS,
        retentionClass: "financial_tax",
        personal: true,
        why: "A few accounts per employment; low volume.",
        deletionWhy:
          "Owner decision of 31 December 2026: a retired account is kept as long as the payroll records that used it, and one that never paid anybody for 180 days. BUILT: the second part (sql/1600). NOT BUILT: a purge of an account that paid, or might have, because no payroll record is purged yet (Issue #1447). The figures of this descriptor are the class of the module and not the 180 days, which the database holds.",
        indexColumns: ["tenant_id", "proposed_at", "id"],
        cursorColumn: "proposed_at"
      }),
      existingAdopter: {
        jobCommand: "bun run hr-payroll:payout-accounts:purge",
        purgeFunctionRef:
          "awcms_hr_payroll_purge_retired_payout_accounts (sql/1600), run by src/modules/hr-payroll/application/hr-payroll-payout-retention-job.ts",
        description:
          "Deletes only the retired accounts that never paid anybody, 180 days after retirement, unless a legal hold or a processing restriction holds them. The worker may not read the table, so it is reported as not counted (PAYROLL_NOT_COUNTED_DELEGATED_TABLES)."
      }
    },
    retained({
      key: "hr_payroll.periods",
      tableName: "awcms_hr_payroll_periods",
      retentionClass: "financial_tax",
      personal: false,
      noCeiling: true,
      why: "About one row per month and tenant.",
      deletionWhy:
        "The runs of a period point at it, so it stays as long as they do. A voided period (a typing mistake) stays as the record of who voided it and why.",
      indexColumns: ["tenant_id", "starts_on", "id"]
    }),
    retained({
      key: "hr_payroll.runs",
      tableName: RUNS,
      retentionClass: "financial_tax",
      personal: true,
      why: "A few runs per month and tenant.",
      deletionWhy:
        "A run is kept as long as the longest-kept employment it pays: its period starts when that employment ends, not when the run was made. A cancelled run stays as the record of who cancelled it and why.",
      indexColumns: ["tenant_id", "created_at", "id"]
    }),
    retained({
      key: "hr_payroll.run_lines",
      tableName: RUN_LINES,
      retentionClass: "financial_tax",
      personal: true,
      why: "Several rows per employee and month: the largest payroll table, still small enough to stay in one piece.",
      deletionWhy:
        "What a person was paid. Added or marked as removed only while its run is open; from the approval on it is frozen, and its period starts when the employment ends.",
      indexColumns: ["tenant_id", "run_id", "created_at", "id"]
    }),
    retained({
      key: "hr_payroll.payslips",
      tableName: PAYSLIPS,
      retentionClass: "financial_tax",
      personal: true,
      why: "One row per employment and run.",
      deletionWhy:
        "What a person was told they were paid. Immutable apart from its release and acknowledgement; its period starts when the employment ends, not when the run was made.",
      indexColumns: ["tenant_id", "run_id", "derived_at", "id"],
      cursorColumn: "derived_at"
    }),
    retained({
      key: "hr_payroll.payslip_notes",
      tableName: PAYSLIP_NOTES,
      retentionClass: "financial_tax",
      personal: true,
      why: "A correction is rare; at most 20 notes per payslip.",
      deletionWhy:
        "The correction of a payslip, append-only. It stays as long as the payslip it corrects.",
      indexColumns: ["tenant_id", "payslip_id", "noted_at", "id"],
      cursorColumn: "noted_at"
    }),
    retained({
      key: "hr_payroll.run_events",
      tableName: RUN_EVENTS,
      retentionClass: "financial_tax",
      personal: true,
      why: "About five rows per run.",
      deletionWhy:
        "The record of who did which step of a run, append-only. It stays as long as the run.",
      indexColumns: ["tenant_id", "run_id", "seq"],
      cursorColumn: "occurred_at"
    }),
    retained({
      key: "hr_payroll.run_calculations",
      tableName: RUN_CALCULATIONS,
      retentionClass: "financial_tax",
      personal: true,
      why: "A few rows per run, at most fifty.",
      deletionWhy:
        "The settings and rule versions a run was calculated with, so that a payment can be explained. It stays as long as the run.",
      indexColumns: ["tenant_id", "run_id", "attempt"],
      cursorColumn: "created_at"
    }),
    retained({
      key: "hr_payroll.run_findings",
      tableName: RUN_FINDINGS,
      retentionClass: "financial_tax",
      personal: true,
      why: "A row per employee or rule set that a calculation could not settle.",
      deletionWhy:
        "Why a person was not paid by a calculation. It stays as long as the calculation it belongs to.",
      indexColumns: ["tenant_id", "calculation_id", "id"],
      cursorColumn: "created_at"
    }),
    retained({
      key: "hr_payroll.recovery_approvals",
      tableName: RECOVERY_APPROVALS,
      retentionClass: "financial_tax",
      personal: true,
      why: "One row per overpayment that is netted.",
      deletionWhy:
        "Why an overpayment could be taken back from later pay. It stays as long as the run lines it explains.",
      indexColumns: ["tenant_id", "recovery_line_id"],
      cursorColumn: "approved_at"
    }),
    retained({
      key: "hr_payroll.deduction_types",
      tableName: DEDUCTION_TYPES,
      retentionClass: "financial_tax",
      personal: false,
      noCeiling: true,
      why: "A handful of versions per tenant.",
      deletionWhy:
        "The legal ground of every deduction that used it, so it stays as long as the longest-kept run that names it.",
      indexColumns: ["tenant_id", "created_at", "id"]
    }),
    // ADR-0201 lists no period for a decision. The rule tables and the publications,
    // which hold no date of their own, are in `exemptions` below.
    retained({
      key: "hr_payroll.rule_run_decisions",
      tableName: RULE_RUN_DECISIONS,
      retentionClass: "financial_tax",
      personal: false,
      noCeiling: true,
      why: "A few rows per back-dated publication.",
      deletionWhy:
        "Why a finalized run was corrected or left as it is. Its own period is NOT DECIDED (ADR-0201 lists none); it stays as long as the run and the version it names.",
      indexColumns: ["tenant_id", "rule_version_id", "run_id"],
      cursorColumn: "decided_at"
    }),
    retained({
      key: "hr_payroll.settings",
      tableName: "awcms_hr_payroll_settings",
      retentionClass: "system_event",
      personal: false,
      why: "One live row per tenant.",
      deletionWhy:
        "No purge by age: live configuration, whatever the figures of this descriptor say. Deleting the row would silently return the tenant to the strict default.",
      indexColumns: ["tenant_id"]
    })
  ],
  exemptions: {
    boundedByDesign: [
      {
        table: RULE_SETS,
        reason:
          "Issue #958. Every row is authored by a person, never by traffic, and the database allows at most 200 per tenant (sql/1381). Its versions point at it, so it stays as long as they do. The period of a set that no run used is NOT DECIDED: ADR-0201 lists none, so nothing removes it. A purge by age would delete the set whose rules are in force."
      },
      {
        table: RULE_VERSIONS,
        reason:
          "Issue #958. Every row is authored by a person, never by traffic, and the database allows at most 500 per set (sql/1381). ADR-0201 keeps a version as long as the longest-kept run that used it; that is decided, not built (Issue #1447). The period of a draft, and of a published version no run used, is NOT DECIDED, so nothing removes them. A purge by age would delete the version in force for a rule that has not changed in years. A version is undeletable by trigger (sql/1240)."
      },
      {
        table: RULE_RETIREMENTS,
        reason:
          "Issue #960. Every row is authored by a person, never by traffic, and the database allows one person at most 5 per set in 24 hours (sql/1510). A confirmed one says from when a set no longer applies, so it stays as long as the set. Its own period is NOT DECIDED (ADR-0201 lists none), so nothing removes it."
      },
      {
        table: CALCULATION_SETTINGS,
        reason:
          "Issue #960. One live row per tenant, by its primary key (sql/1510). Live configuration: no purge by age. Its own period is NOT DECIDED."
      },
      {
        table: RULE_PUBLICATIONS,
        reason:
          "Issue #958. At most one row per version, by a unique key, so the limit of the versions bounds it (sql/1381). Which revision was put into force; the version holds who did it and when. Its own period is NOT DECIDED (ADR-0201 lists none), so nothing removes it and it stays with the version it explains. A publication is undeletable by trigger."
      }
    ],
    noSubjectData: [
      {
        table: RULE_PUBLICATIONS,
        reason:
          "Issue #958. An id of a pay rule version and a revision number, nothing about a person and no free text. Who published it is on the version, which has its own subject-data entry; the decisions a publication carries are stored in their own table and the column that brings them is always empty (sql/1381)."
      }
    ]
  },
  subjectData: [
    {
      key: "hr_payroll.pay_rule_sets",
      tableName: RULE_SETS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [{ column: "created_by", references: "tenant_user" }],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "A code and the date that picks a version. A person appears only as the stamp of whoever created the set, which resolves to nobody once the identity is anonymised."
    },
    {
      key: "hr_payroll.pay_rule_versions",
      tableName: RULE_VERSIONS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [
        { column: "created_by", references: "tenant_user" },
        { column: "updated_by", references: "tenant_user" },
        { column: "published_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The terms a tenant applies to everybody, with the citation it relies on. It names no employee who is paid. A person appears only as the stamp of whoever drafted, edited or published a version, which resolves to nobody once the identity is anonymised. A published version is immutable and a run records it, so it is retained with the runs."
    },
    {
      key: "hr_payroll.pay_rule_set_retirements",
      tableName: RULE_RETIREMENTS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [
        { column: "requested_by", references: "tenant_user" },
        { column: "confirmed_by", references: "tenant_user" },
        { column: "withdrawn_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The date from which a pay rule set no longer applies, with a reason code. It names no employee who is paid. A person appears only as the stamp of whoever proposed, confirmed or withdrew it, which resolves to nobody once the identity is anonymised. Kept with the set."
    },
    {
      key: "hr_payroll.pay_calculation_settings",
      tableName: CALCULATION_SETTINGS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [{ column: "updated_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "One row per tenant with what it states for a calculation. The only link to a person is the stamp of whoever last changed it, which resolves to nobody once the identity is anonymised."
    },
    {
      key: "hr_payroll.rule_run_decisions",
      tableName: RULE_RUN_DECISIONS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [{ column: "decided_by", references: "tenant_user" }],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "What was decided about a finalized run when a rule was published for its period. It names a run, not an employee, and no amount. `correction_reason` is free text that the API and the docs say must not name a person. A person appears only as the stamp of whoever decided, which resolves to nobody once the identity is anonymised. Append-only, and kept with the run it explains."
    },
    {
      key: "hr_payroll.compensation",
      tableName: COMPENSATION,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      // ADR-0142: the person paid is reached through the employment, never
      // through the stamps of the people who proposed or decided.
      subjectColumns: [],
      subjectVia: {
        column: "employment_id",
        parentKey: "hr_workforce.employments",
        parentColumns: ["profile_id"]
      },
      exportable: true,
      erasure: "retain_under_obligation",
      rationale:
        "A person's agreed pay. The export hands it out only to a caller who also holds `hr_payroll.compensation.read`, withholds it and says so otherwise, and records the read as a sensitive read. The person is reached through the employment (`profile_id` only). The actor stamps name the proposer and the approver and are not subject columns. No name, identifier, contact or free text is stored (`reason_code` is a code). A decided version is immutable and kept under the employer's labour and tax obligations, so an erasure does not rewrite it; anonymising the profile leaves it resolving to no recognisable person."
    },
    {
      key: "hr_payroll.payout_accounts",
      tableName: PAYOUT_ACCOUNTS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [],
      subjectVia: {
        column: "employment_id",
        parentKey: "hr_workforce.employments",
        parentColumns: ["profile_id"]
      },
      exportable: true,
      erasure: "retain_under_obligation",
      redactedColumns: [
        "account_ciphertext",
        "account_hash",
        "hash_key_id",
        "account_mask",
        "holder_name",
        "bank_code"
      ],
      rationale:
        "The bank or wallet account a person is paid to. The subject export does not hand it out: it registers no permission for this table, so it names the table as withheld, and whoever answers the person takes the account from the payout account routes. The redacted columns are the ones ADR-0137 keeps out of every export. The person is reached through the employment (`profile_id` only); the actor stamps are not subject columns. `holder_name` is the name on the account and may name somebody else. An erasure does not rewrite a row: while the employment is paid the account is needed, and a retired one that paid is kept; only one that never paid anybody is deleted, after 180 days (`dataLifecycle` above)."
    },
    {
      key: "hr_payroll.periods",
      tableName: "awcms_hr_payroll_periods",
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [
        { column: "created_by", references: "tenant_user" },
        { column: "locked_by", references: "tenant_user" },
        { column: "voided_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The payroll calendar of the tenant: dates and a status. A person appears only as the stamp of whoever created, locked or voided a period, which resolves to nobody once the identity is anonymised."
    },
    {
      key: "hr_payroll.run_lines",
      tableName: RUN_LINES,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [],
      subjectVia: {
        column: "employment_id",
        parentKey: "hr_workforce.employments",
        parentColumns: ["profile_id"]
      },
      exportable: true,
      erasure: "retain_under_obligation",
      rationale:
        "What a person was paid, line by line. The export hands it out only to a caller who also holds `hr_payroll.run_lines.read`, withholds it and says so otherwise, and records the read as a sensitive read. The person is reached through the employment (`profile_id` only). `payee_tenant_user_id` is the login the line recorded so that nobody approves their own pay later; `created_by` and `removed_by` name whoever wrote or removed the line. None is a subject column. No name, identifier, contact or free text is stored. Frozen from the approval of the run and kept under the employer's labour and tax obligations, so an erasure does not rewrite it."
    },
    {
      key: "hr_payroll.payslips",
      tableName: PAYSLIPS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [],
      subjectVia: {
        column: "employment_id",
        parentKey: "hr_workforce.employments",
        parentColumns: ["profile_id"]
      },
      exportable: true,
      erasure: "retain_under_obligation",
      rationale:
        "The totals of what a person was paid in one run. The export hands it out only to a caller who also holds `hr_payroll.payslips.read`, withholds it and says so otherwise, and records the read as a sensitive read. The person is reached through the employment (`profile_id` only). `payout_account_id` is an opaque id, never an account number. No name, identifier, contact or free text is stored. Immutable and kept under the employer's labour and tax obligations, so an erasure does not rewrite it."
    },
    {
      key: "hr_payroll.payslip_notes",
      tableName: PAYSLIP_NOTES,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [],
      subjectVia: {
        column: "employment_id",
        parentKey: "hr_workforce.employments",
        parentColumns: ["profile_id"]
      },
      exportable: true,
      erasure: "retain_under_obligation",
      rationale:
        "A correction note on one person's payslip, free text the person is shown. The export hands it out only to a caller who also holds `hr_payroll.payslips.read`, withholds it and says so otherwise, and records the read as a sensitive read. The person is reached through the employment (`profile_id` only); `noted_by` names whoever wrote the note and is not a subject column. Append-only and kept with the payslip."
    },
    {
      key: "hr_payroll.run_calculations",
      tableName: RUN_CALCULATIONS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [{ column: "created_by", references: "tenant_user" }],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The settings and rule versions of one calculation of a run: terms of everybody, no employee who is paid and no amount of pay. A person appears only as the stamp of whoever calculated."
    },
    {
      key: "hr_payroll.run_findings",
      tableName: RUN_FINDINGS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [],
      subjectVia: {
        column: "employment_id",
        parentKey: "hr_workforce.employments",
        parentColumns: ["profile_id"]
      },
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Why a calculation did not pay a person: a code, no amount and no free text. The export names the table as withheld, and whoever answers the person reads it from the calculation of the run, which needs `hr_payroll.run_lines.read`. Kept with the run."
    },
    {
      key: "hr_payroll.runs",
      tableName: RUNS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [
        { column: "created_by", references: "tenant_user" },
        { column: "calculated_by", references: "tenant_user" },
        { column: "approved_by", references: "tenant_user" },
        { column: "finalized_by", references: "tenant_user" },
        { column: "paid_by", references: "tenant_user" },
        { column: "cancelled_by", references: "tenant_user" },
        { column: "reverses_paid_by", references: "tenant_user" },
        { column: "reversed_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "The header of a run: state, counts and totals. A person appears only as the stamp of whoever did a step. The export does not return it, because the totals are the pay of other people; what the subject was paid is in `hr_payroll.run_lines`."
    },
    {
      key: "hr_payroll.run_events",
      tableName: RUN_EVENTS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [
        { column: "actor_tenant_user_id", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Who did which step of a run and when; no amount and no employee who is paid. Append-only, and kept with the run it explains."
    },
    {
      key: "hr_payroll.recovery_approvals",
      tableName: RECOVERY_APPROVALS,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [{ column: "approved_by", references: "tenant_user" }],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Who allowed an overpayment to be netted, under which clause. The employee is reached through the run line, which `hr_payroll.run_lines` exports with the amount; the clause is the same for everybody. Kept with the line it explains."
    },
    {
      key: "hr_payroll.deduction_types",
      tableName: DEDUCTION_TYPES,
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [
        { column: "created_by", references: "tenant_user" },
        { column: "published_by", references: "tenant_user" },
        { column: "retired_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "A deduction type with the legal ground the tenant relies on. A person appears only as the stamp of whoever drafted, published or withdrew it, which resolves to nobody once the identity is anonymised."
    },
    {
      key: "hr_payroll.settings",
      tableName: "awcms_hr_payroll_settings",
      ownerModuleKey: HR_PAYROLL_MODULE_KEY,
      subjectColumns: [{ column: "updated_by", references: "tenant_user" }],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "One row per tenant with the segregation-of-duties mode. The only link to a person is the stamp of whoever last changed it, which resolves to nobody once the identity is anonymised."
    }
  ]
});
