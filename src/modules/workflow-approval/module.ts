import { defineModule } from "../_shared/module-contract";
import { PLATFORM_SECTION_PLATFORM } from "../_shared/platform-sidebar-sections";

export const workflowApprovalModule = defineModule({
  key: "workflow",
  name: "Workflow Approval",
  version: "2.0.0",
  status: "active",
  description:
    "Managed, versioned workflow-definition engine ported from awcms-mini's proven workflow-approval module: draft/publish/retire lifecycle with immutable published/retired versions and version pinning per instance, generic nodes/transitions (sequential approval, bounded conditional routing, parallel/join fan-out/fan-in, notify), quorum/any/all approval rules, effective-dated delegation/substitution, escalation/timeout policies processed by a scheduled worker job, and administrative recovery (reassign/cancel/force-decision) with explicit permissions, reason, Idempotency-Key, and full audit. Self-approval guard reused unchanged from identity_access's ABAC evaluator. Module-contributed condition resolvers/actions are a static, reviewed-source-code registry (`infrastructure/condition-action-registry.ts`) — never runtime-registered or arbitrary tenant-supplied code (doc 21 §3 decision tree, node Q5). See README.",
  dependencies: ["tenant_admin", "identity_access", "domain_event_runtime"],
  type: "system",
  permissions: [
    {
      activityCode: "approval",
      action: "read",
      description: "Read workflow tasks and instances"
    },
    {
      activityCode: "approval",
      action: "approve",
      description: "Record a workflow task decision"
    },
    {
      activityCode: "definition",
      action: "read",
      description: "Read workflow definitions and version history"
    },
    {
      activityCode: "definition",
      action: "create",
      description: "Create a new draft workflow definition"
    },
    {
      activityCode: "definition",
      action: "update",
      description: "Update an existing draft workflow definition"
    },
    {
      activityCode: "definition",
      action: "publish",
      description: "Publish/activate a draft workflow definition version"
    },
    {
      activityCode: "definition",
      action: "retire",
      description: "Retire an active workflow definition version"
    },
    {
      activityCode: "definition",
      action: "delete",
      description: "Soft-delete a draft workflow definition"
    },
    {
      activityCode: "recovery",
      action: "reassign",
      description: "Reassign a pending workflow task to another tenant user"
    },
    {
      activityCode: "recovery",
      action: "cancel",
      description: "Cancel a running workflow instance"
    },
    {
      activityCode: "recovery",
      action: "force_decide",
      description:
        "Force-approve or force-reject a pending workflow task, bypassing quorum"
    },
    {
      activityCode: "delegation",
      action: "read",
      description: "Read workflow delegation/substitute assignments"
    },
    {
      activityCode: "delegation",
      action: "create",
      description: "Create a workflow delegation/substitute assignment"
    },
    {
      activityCode: "delegation",
      action: "revoke",
      description: "Revoke a workflow delegation/substitute assignment"
    }
  ],
  /**
   * ADR-0094 wave 2 (Issue #557).
   *
   * Approval history is evidence, and the reasons written in it are about
   * PEOPLE: who approved, who was asked and did not, who acted on somebody
   * else's behalf. All of it exports, none of it is deleted, and the
   * severance chain is what detaches it.
   */
  subjectData: [
    {
      key: "workflow.workflow_decisions",
      tableName: "awcms_workflow_decisions",
      ownerModuleKey: "workflow",
      subjectColumns: [
        {
          column: "decided_by_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        {
          column: "on_behalf_of_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Approvals and rejections this person made, the reason they gave, and any administrative override they used. Both columns are named because acting FOR somebody is a different fact from acting AS them, and a descriptor naming only the decider would lose every delegated decision. Retention basis (Issue #1818, ADR-0185): a decision lives and dies with its whole instance, never alone, and the instance is purge-eligible 1,825 days after it completed (longer for a governed resource type, see awcms_workflow_resource_retention; never while an HR correction, procurement document or OMES request still points at it; held by a legal hold). The purge job `workflow:purge` (S3) exists but ships off: it is a dry run unless `--commit` and WORKFLOW_PURGE_ENABLED=true are both present and its crontab line is commented out, so nothing is deleted until the owner enables it per environment (S5)."
    },
    {
      key: "workflow.workflow_task_assignments",
      tableName: "awcms_workflow_task_assignments",
      ownerModuleKey: "workflow",
      subjectColumns: [
        {
          column: "tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        {
          column: "reassigned_to_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        {
          column: "reassigned_by_tenant_user_id",
          references: "tenant_user",
          kind: "actor"
        }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "What this person was asked to decide, and what was taken off them and given to somebody else. A reassignment away from a person is a fact about them that no other table records. Retention basis (Issue #1818, ADR-0185): a seat goes with its whole instance, 1,825 days after the instance completed (see the decisions descriptor); the purge job `workflow:purge` removes it with the instance and ships off until the owner enables it (S5)."
    },
    {
      key: "workflow.workflow_delegations",
      tableName: "awcms_workflow_delegations",
      ownerModuleKey: "workflow",
      subjectColumns: [
        {
          column: "delegator_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        {
          column: "delegate_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        {
          column: "created_by_tenant_user_id",
          references: "tenant_user",
          kind: "actor"
        },
        {
          column: "revoked_by_tenant_user_id",
          references: "tenant_user",
          kind: "actor"
        }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Standing authority this person handed to somebody else, or received. Four columns because a delegation names two people and its lifecycle names two more, and each is the subject of a different request. Retention basis (Issue #1818, ADR-0185 section 8, a later slice): eligible 1,825 days after it was revoked or ended, never while open-ended and active, and held while a surviving on-behalf decision of its window still rests on it, and by a legal hold (tenant-wide or on this descriptor) until 30 days after the hold was released or lapsed. The job `workflow:purge` purges delegations after the instances once the owner enables it (sql/956); a guard trigger stamps the revocation clock so no writer can age a delegation."
    },
    {
      key: "workflow.workflow_instances",
      tableName: "awcms_workflow_instances",
      ownerModuleKey: "workflow",
      subjectColumns: [
        {
          column: "requested_by_tenant_user_id",
          references: "tenant_user",
          kind: "subject"
        },
        {
          column: "cancelled_by_tenant_user_id",
          references: "tenant_user",
          kind: "actor"
        }
      ],
      exportable: true,
      erasure: "severed_with_subject_row",
      rationale:
        "Approvals this person started or withdrew, with the reason they gave for cancelling. `facts` is the business payload under review, which is about the RESOURCE rather than the requester. Retention basis (Issue #1818, ADR-0185): the unit of purge is a whole finished instance (approved, rejected or cancelled), 1,825 days after the database stamped `completed_at` (sql/755; `updated_at` for an instance that finished earlier), or after the floor of its resource type if longer (hr_attendance_correction and procurement_document 120 months); an instance an HR correction, a procurement document or an OMES request still references is never purged, and `facts` is kept whole until the instance goes. The purge job `workflow:purge` (S3) exists but ships off: it is a dry run unless `--commit` and WORKFLOW_PURGE_ENABLED=true are both present and its crontab line is commented out, so nothing is deleted until the owner enables it per environment (S5).",
      redactedColumns: ["facts"]
    },
    {
      key: "workflow.workflow_definitions",
      tableName: "awcms_workflow_definitions",
      ownerModuleKey: "workflow",
      subjectColumns: [
        { column: "created_by_tenant_user_id", references: "tenant_user" },
        { column: "published_by_tenant_user_id", references: "tenant_user" },
        { column: "retired_by_tenant_user_id", references: "tenant_user" },
        { column: "deleted_by", references: "tenant_user" },
        { column: "restored_by", references: "tenant_user" }
      ],
      exportable: false,
      erasure: "severed_with_subject_row",
      rationale:
        "The tenant's approval rules themselves. Not personal data — the graph describes a process — but every lifecycle step is stamped with who took it, so five columns reach a person."
    },
    {
      key: "workflow.workflow_tasks",
      tableName: "awcms_workflow_tasks",
      ownerModuleKey: "workflow",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "A task is a node in a running approval — quorum rule, due date, status — and names nobody. The people are in the assignments and decisions that hang off it, which answer for themselves; the task must survive them or those rows lose the thing they decided. Retention basis (Issue #1818, ADR-0185): a task follows its instance and goes only with the whole instance, never alone (the purge job `workflow:purge` removes it with the instance and ships off until the owner enables it, S5)."
    },
    {
      key: "workflow.workflow_join_arrivals",
      tableName: "awcms_workflow_join_arrivals",
      ownerModuleKey: "workflow",
      unreachableBySubject: true,
      subjectColumns: [],
      exportable: false,
      erasure: "retain_under_obligation",
      rationale:
        "Bookkeeping for parallel approval branches reaching a join node. Pure graph state with no person in it and no column a subject could be matched on. Retention basis (Issue #1818, ADR-0185): a join arrival follows its instance and goes only with the whole instance, never alone (the purge job `workflow:purge` removes it with the instance and ships off until the owner enables it, S5)."
    }
  ],
  events: {
    asyncApiPath: "asyncapi/awcms-domain-events.asyncapi.yaml",
    publishes: [
      "awcms.workflow.instance.started",
      "awcms.workflow.instance.advanced",
      "awcms.workflow.instance.approved",
      "awcms.workflow.instance.rejected",
      "awcms.workflow.instance.cancelled",
      "awcms.workflow.task.escalated",
      "awcms.workflow.delegation.created",
      "awcms.workflow.delegation.revoked"
    ]
  },
  jobs: [
    {
      command: "bun run workflow:escalations:dispatch",
      schedule: {
        mode: "cron",
        expression: "2-59/5 * * * *",
        backlog: "bounded"
      },
      purpose:
        "Escalate awcms_workflow_tasks rows past their due_at for every active tenant (bounded batch, advisory lock, idempotent per escalation step).",
      recommendedSchedule: "Every 1-5 minutes via cron/systemd timer.",
      environmentNotes:
        "Pure PostgreSQL/in-process operation — no external network egress. Safe in offline/LAN deployments.",
      safeInOfflineLan: true
    },
    {
      command: "bun run workflow:purge",
      schedule: {
        mode: "cron",
        expression: "40 3 * * *",
        backlog: "review-before-first-run",
        backlogNote:
          "Deletes finished approvals whole and irreversibly: the first pass reaches every approved, rejected or cancelled instance already older than 1,825 days (longer for a governed resource type), because the clock is a fact set long ago. ADR-0185 owner decision 7: the owner reads a `--dry-run` report per environment first, then sets WORKFLOW_PURGE_ENABLED=true, runs ONE tenant with `--commit --tenant=<uuid>`, and only then enables the crontab line with `--commit`."
      },
      purpose:
        "Removes a finished workflow instance (approved, rejected, cancelled) and everything that hangs off it, whole, 1,825 days after the database stamped its completion, or after the floor of its resource type if longer (hr_attendance_correction and procurement_document 120 months), through the reviewed definer function awcms_workflow_purge_instance (Issue #1818, ADR-0185 S3). An instance that an HR correction, a procurement document or an OMES request still references, that a legal hold covers, or that is not yet old enough is never touched; the function re-decides inside the database. A dry run unless --commit and WORKFLOW_PURGE_ENABLED=true are both present. After the instances it purges delegations 1,825 days after they ended (ADR-0185 S4); a legal hold released, or lapsed, less than 30 days ago still holds both (owner decision of 17 December 2026). The dry run UNDER-REPORTS delegations: a real run purges instances first and frees the delegations that only those instances' decisions held.",
      recommendedSchedule:
        "Daily via cron/systemd timer, only after the owner enabled it for the environment (ADR-0185 S5). Run with --dry-run first to see how many instances are eligible per tenant and why the rest are held (resource floor, referrer, legal hold, citing decision); the first commit run is limited to one tenant with --tenant=<uuid>.",
      environmentNotes:
        "Database-only operation, no external network dependency. Connects ONLY through WORKFLOW_PURGE_DATABASE_URL as its own role awcms_workflow_purge (sql/792, sql/947), with no fallback and no shared login in its environment: the role holds EXECUTE on five definer functions (the four purge ones and the read-only dry-run breakdown), the tenant ids and its own audit INSERT, and no privilege on any workflow table. Visits every tenant whatever its status. Takes the tenant's shared retention lock before each purge so a legal hold created meanwhile is honoured (Issue #1938). One transaction per instance; bounded passes with a keyset cursor. Safe to run alongside request traffic (maintenance work class).",
      safeInOfflineLan: true
    }
  ],
  api: {
    openApiPath: "openapi/modules/workflow-approval.openapi.yaml",
    basePath: "/api/v1/workflows"
  },
  // The inbox half of this module's admin surface (ADR-0051). Definition
  // authoring is deliberately NOT here — it needs a graph editor, not a corner
  // of the inbox — so it will arrive as its own entry alongside this one.
  // Gated on `approval.read`: an approver who can see nothing else on the page
  // should still reach it.
  navigation: [
    {
      labelKey: "admin.layout.nav_approvals",
      path: "/admin/approvals",
      sectionLabelKey: PLATFORM_SECTION_PLATFORM,
      sectionScope: "shared",
      order: 62,
      requiredPermission: "workflow.approval.read"
    }
  ]
});
