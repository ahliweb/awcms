/**
 * `hr_payroll` access guard definitions (Issue #957, ADR-0132, ADR-0136).
 *
 * Every handler passes one of these to `defineTenantRoute`'s `authorize`, which
 * calls `authorizeInTransaction` (ADR-0063). Written as LITERAL objects because
 * `access:permissions:enforcement:check` recognises a guard by seeing
 * `moduleKey`, `activityCode` and `action` together as string literals.
 *
 * Until the deployment records an approved DPIA addendum, the chokepoint refuses
 * every one of them (`_shared/payroll-dpia-addendum-gate.ts`, Issue #1449).
 */
export const HR_PAYROLL_MODULE_KEY = "hr_payroll";

export const HR_PAYROLL_GUARDS = {
  compensation: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "compensation",
      action: "read" as const
    },
    create: {
      moduleKey: "hr_payroll",
      activityCode: "compensation",
      action: "create" as const
    },
    approve: {
      moduleKey: "hr_payroll",
      activityCode: "compensation",
      action: "approve" as const
    }
  },
  periods: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "periods",
      action: "read" as const
    },
    create: {
      moduleKey: "hr_payroll",
      activityCode: "periods",
      action: "create" as const
    },
    lock: {
      moduleKey: "hr_payroll",
      activityCode: "periods",
      action: "lock" as const
    }
  },
  runs: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "read" as const
    },
    create: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "create" as const
    },
    cancel: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "cancel" as const
    },
    calculate: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "calculate" as const
    },
    approve: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "approve" as const
    },
    finalise: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "finalise" as const
    },
    pay: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "pay" as const
    },
    reverse: {
      moduleKey: "hr_payroll",
      activityCode: "runs",
      action: "reverse" as const
    }
  },
  runLines: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "run_lines",
      action: "read" as const
    }
  },
  payslips: {
    // Also the guard of the employee's own routes, widened by an ownership grant.
    read: {
      moduleKey: "hr_payroll",
      activityCode: "payslips",
      action: "read" as const
    },
    export: {
      moduleKey: "hr_payroll",
      activityCode: "payslips",
      action: "export" as const
    }
  },
  payslipNotes: {
    create: {
      moduleKey: "hr_payroll",
      activityCode: "payslip_notes",
      action: "create" as const
    }
  },
  payslipAcknowledgements: {
    create: {
      moduleKey: "hr_payroll",
      activityCode: "payslip_acknowledgements",
      action: "create" as const
    }
  },
  deductionTypes: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "deduction_types",
      action: "read" as const
    },
    create: {
      moduleKey: "hr_payroll",
      activityCode: "deduction_types",
      action: "create" as const
    },
    publish: {
      moduleKey: "hr_payroll",
      activityCode: "deduction_types",
      action: "publish" as const
    }
  },
  rules: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "rules",
      action: "read" as const
    },
    create: {
      moduleKey: "hr_payroll",
      activityCode: "rules",
      action: "create" as const
    },
    publish: {
      moduleKey: "hr_payroll",
      activityCode: "rules",
      action: "publish" as const
    },
    retire: {
      moduleKey: "hr_payroll",
      activityCode: "rules",
      action: "retire" as const
    }
  },
  payoutAccounts: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "payout_accounts",
      action: "read" as const
    },
    update: {
      moduleKey: "hr_payroll",
      activityCode: "payout_accounts",
      action: "update" as const
    },
    approve: {
      moduleKey: "hr_payroll",
      activityCode: "payout_accounts",
      action: "approve" as const
    },
    reveal: {
      moduleKey: "hr_payroll",
      activityCode: "payout_accounts",
      action: "reveal" as const
    }
  },
  sodPolicy: {
    read: {
      moduleKey: "hr_payroll",
      activityCode: "sod_policy",
      action: "read" as const
    },
    configure: {
      moduleKey: "hr_payroll",
      activityCode: "sod_policy",
      action: "configure" as const
    }
  }
};
