/**
 * `subject-data:registry:check` — ADR-0094 wave 2, Issue #557.
 *
 * The coverage gate asks whether every table ANSWERED. This one asks whether
 * the answers are TRUE, and every test below plants a defect that would have
 * been invisible in review and silent at runtime.
 *
 * That is the bar these assertions are written to. It is not enough that the
 * gate goes green on the real registry — a gate that only ever passes proves
 * nothing — so each rule is exercised by feeding it the exact mistake it
 * exists to catch and checking that it goes RED.
 */
import { describe, expect, test } from "bun:test";

import {
  ACTOR_ROW_COLUMN_EXCEPTIONS,
  JOINED_ERASURE_KEYS,
  findSubjectRegistryProblems,
  parseAppRolePrivileges,
  parseForeignKeyTargets,
  parseTableColumns,
  readMigrations
} from "../scripts/subject-data-registry-check";
import { listModules } from "../src/modules";
import {
  buildSubjectPlan,
  erasureTargets
} from "../src/modules/data-lifecycle/domain/subject-data-plan";
import type { SubjectDataDescriptor } from "../src/modules/_shared/module-contract";

const COLUMNS = new Map<string, Set<string>>([
  [
    "awcms_child_things",
    new Set(["id", "tenant_id", "thing_id", "created_by"])
  ],
  [
    "awcms_things",
    new Set(["id", "tenant_id", "tenant_user_id", "identity_id", "token_hash"])
  ],
  ["awcms_global_things", new Set(["id", "principal_id"])],
  ["awcms_identities", new Set(["id", "tenant_id", "password_hash"])]
]);

const ALL_PRIVILEGES = new Set(["SELECT", "INSERT", "UPDATE", "DELETE"]);

/** Every planted table fully writable, so the tests below isolate the rule they name. */
const PRIVILEGES = new Map<string, Set<string>>([
  ["awcms_things", ALL_PRIVILEGES],
  ["awcms_global_things", ALL_PRIVILEGES],
  ["awcms_child_things", ALL_PRIVILEGES],
  ["awcms_identities", ALL_PRIVILEGES]
]);

const FOREIGN_KEYS = new Map<string, string>([
  ["awcms_child_things.thing_id", "awcms_things"],
  ["awcms_things.tenant_user_id", "awcms_tenant_users"],
  ["awcms_things.identity_id", "awcms_identities"],
  ["awcms_global_things.principal_id", "awcms_principals"]
]);

/** The descriptor `severed_with_subject_row` depends on. Present unless a test removes it. */
const SEVERANCE_ANCHOR: SubjectDataDescriptor = {
  key: "m.identities",
  tableName: "awcms_identities",
  ownerModuleKey: "m",
  subjectColumns: [{ column: "id", references: "identity", kind: "subject" }],
  exportable: true,
  erasure: "anonymize",
  rationale:
    "the login identity behind the membership, anonymised so every stamp elsewhere stops resolving",
  // ADR-0108: an anchor that names no column writes nothing, so the severance
  // every other descriptor leans on would not have happened. The gate refuses
  // that now, and so this fixture has to be a REAL anchor.
  anonymizedColumns: ["password_hash"]
};

function run(
  descriptors: readonly SubjectDataDescriptor[],
  moduleKey = "m",
  appRolePrivileges: ReadonlyMap<string, Set<string>> = PRIVILEGES
): string[] {
  return findSubjectRegistryProblems({
    modules: [
      { key: moduleKey, subjectData: [SEVERANCE_ANCHOR, ...descriptors] }
    ],
    columns: COLUMNS,
    foreignKeys: FOREIGN_KEYS,
    appRolePrivileges
  }).map((problem) => problem.message);
}

const VALID: SubjectDataDescriptor = {
  key: "m.things",
  tableName: "awcms_things",
  ownerModuleKey: "m",
  subjectColumns: [
    { column: "tenant_user_id", references: "tenant_user", kind: "subject" }
  ],
  exportable: true,
  erasure: "severed_with_subject_row",
  rationale:
    "a long enough sentence to count as a real stated reason for this table"
};

describe("a correct descriptor passes, so the failures below mean something", () => {
  test("the baseline is clean", () => {
    expect(run([VALID])).toEqual([]);
  });
});

describe("the defects that fail SILENTLY at runtime", () => {
  test("a subject column the table does not have is refused", () => {
    // Would read zero rows forever and report success.
    const problems = run([
      {
        ...VALID,
        subjectColumns: [{ column: "nope", references: "tenant_user" }]
      }
    ]);

    expect(problems.join(" ")).toContain("`nope`");
  });

  test("a redaction naming a column that does not exist is refused", () => {
    // Redacting a misspelled column redacts NOTHING and looks exactly like
    // redaction that works — the token still leaves in the export.
    const problems = run([{ ...VALID, redactedColumns: ["toklen_hash"] }]);

    expect(problems.join(" ")).toContain("toklen_hash");
  });

  test("a `references` that disagrees with the real foreign key is refused", () => {
    // The trap ADR-0094 names: a valid uuid bound to the wrong column.
    const problems = run([
      {
        ...VALID,
        subjectColumns: [{ column: "identity_id", references: "tenant_user" }]
      }
    ]);

    expect(problems.join(" ")).toContain("awcms_identities");
  });

  test("but a column with NO foreign key is not second-guessed", () => {
    // Most stamp columns in this schema are bare uuids. Reporting them would
    // train reviewers to ignore this gate.
    const columns = new Map(COLUMNS);
    columns.set(
      "awcms_things",
      new Set([...COLUMNS.get("awcms_things")!, "created_by"])
    );

    const problems = findSubjectRegistryProblems({
      modules: [
        {
          key: "m",
          subjectData: [
            SEVERANCE_ANCHOR,
            {
              ...VALID,
              subjectColumns: [
                {
                  column: "created_by",
                  references: "tenant_user",
                  kind: "subject"
                }
              ]
            }
          ]
        }
      ],
      columns,
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: PRIVILEGES
    });

    expect(problems).toEqual([]);
  });
});

describe("the three-way tenantColumn contract is proved against sql/", () => {
  test("claiming GLOBAL for a table that has tenant_id is refused", () => {
    // Reads to the operator as "out of scope" rather than "missing".
    const problems = run([
      {
        ...VALID,
        tenantColumn: null,
        exportable: false,
        erasure: "retain_under_obligation"
      }
    ]);

    expect(problems.join(" ")).toContain("GLOBAL");
  });

  test("defaulting to tenant_id on a table without it is refused", () => {
    const problems = run([
      {
        ...VALID,
        key: "m.global_things",
        tableName: "awcms_global_things",
        subjectColumns: [{ column: "principal_id", references: "principal" }]
      }
    ]);

    expect(problems.join(" ")).toContain("`tenant_id` bawaan");
  });

  test("a global table may not promise an export it cannot deliver", () => {
    const problems = run([
      {
        ...VALID,
        key: "m.global_things",
        tableName: "awcms_global_things",
        tenantColumn: null,
        subjectColumns: [{ column: "principal_id", references: "principal" }],
        exportable: true,
        erasure: "retain_under_obligation"
      }
    ]);

    expect(problems.join(" ")).toContain("exportable: true");
  });

  test("a global table may not promise an erasure either", () => {
    // One tenant destroying a row that spans the others.
    const problems = run([
      {
        ...VALID,
        key: "m.global_things",
        tableName: "awcms_global_things",
        tenantColumn: null,
        subjectColumns: [{ column: "principal_id", references: "principal" }],
        exportable: false,
        erasure: "hard_delete"
      }
    ]);

    expect(problems.join(" ")).toContain("hard_delete");
  });
});

describe("`principal` cannot become a back door to a cross-tenant read", () => {
  test("naming a principal column on a TENANT table is refused", () => {
    // ADR-0087 and ADR-0088 each planned this read once.
    const columns = new Map(COLUMNS);
    columns.set(
      "awcms_things",
      new Set([...COLUMNS.get("awcms_things")!, "principal_id"])
    );

    const problems = findSubjectRegistryProblems({
      modules: [
        {
          key: "m",
          subjectData: [
            SEVERANCE_ANCHOR,
            {
              ...VALID,
              subjectColumns: [
                { column: "principal_id", references: "principal" }
              ]
            }
          ]
        }
      ],
      columns,
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: PRIVILEGES
    });

    expect(problems.map((problem) => problem.message).join(" ")).toContain(
      "hanya boleh pada deskriptor global"
    );
  });
});

describe("`unreachableBySubject` is enforced in BOTH directions", () => {
  test("an empty subjectColumns list without the flag is refused", () => {
    const problems = run([{ ...VALID, subjectColumns: [] }]);

    expect(problems.join(" ")).toContain("unreachableBySubject");
  });

  test("the flag together with named columns is refused", () => {
    // Both cannot be true; the named column proves reachability.
    const problems = run([
      {
        ...VALID,
        unreachableBySubject: true,
        exportable: false,
        erasure: "retain_under_obligation"
      }
    ]);

    expect(problems.join(" ")).toContain("kolom subjek");
  });

  test("the flag may not be used to opt a table out of exporting", () => {
    const problems = run([
      {
        ...VALID,
        subjectColumns: [],
        unreachableBySubject: true,
        exportable: true,
        erasure: "retain_under_obligation"
      }
    ]);

    expect(problems.join(" ")).toContain("tak terjangkau subjek");
  });
});

describe("`status_transition_then_purge` names a column the executor writes", () => {
  test("refused when the table has no `revoked_at`", () => {
    // The coupling is invisible from both sides: the descriptor says "flip a
    // status" without saying which, and the executor writes one hard-coded
    // column. Without this the mismatch surfaces mid-erasure, after the
    // request has already been claimed.
    const problems = run([
      { ...VALID, erasure: "status_transition_then_purge" }
    ]);

    expect(problems.join(" ")).toContain("revoked_at");
  });

  test("refused when the table has `revoked_at` but no `revoked_by_tenant_user_id` (the executor writes both, Issue #1845)", () => {
    const columns = new Map(COLUMNS);
    columns.set(
      "awcms_things",
      new Set([...COLUMNS.get("awcms_things")!, "revoked_at"])
    );

    const problems = findSubjectRegistryProblems({
      modules: [
        {
          key: "m",
          subjectData: [
            SEVERANCE_ANCHOR,
            { ...VALID, erasure: "status_transition_then_purge" }
          ]
        }
      ],
      columns,
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: PRIVILEGES
    });

    expect(problems.map((problem) => problem.message).join(" ")).toContain(
      "revoked_by_tenant_user_id"
    );
  });

  test("accepted when it does", () => {
    const columns = new Map(COLUMNS);
    columns.set(
      "awcms_things",
      new Set([
        ...COLUMNS.get("awcms_things")!,
        "revoked_at",
        "revoked_by_tenant_user_id"
      ])
    );

    const problems = findSubjectRegistryProblems({
      modules: [
        {
          key: "m",
          subjectData: [
            SEVERANCE_ANCHOR,
            { ...VALID, erasure: "status_transition_then_purge" }
          ]
        }
      ],
      columns,
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: PRIVILEGES
    });

    expect(problems).toEqual([]);
  });
});

describe("an erasure mode must be within what the RUNTIME ROLE may do", () => {
  // Found by RUNNING the erasure, not by reading it: two descriptors declared
  // `hard_delete` on tables ADR-0087 (`sql/114`) had deliberately retired to
  // read-only. Every pure gate was green; the failure would have been a 42501
  // in production, mid-erasure, after the request was claimed.
  const READ_ONLY = new Map<string, Set<string>>([
    ["awcms_things", new Set(["SELECT"])],
    ["awcms_identities", ALL_PRIVILEGES]
  ]);

  function runWith(
    descriptor: SubjectDataDescriptor,
    privileges: Map<string, Set<string>>
  ): string[] {
    return findSubjectRegistryProblems({
      modules: [{ key: "m", subjectData: [SEVERANCE_ANCHOR, descriptor] }],
      columns: COLUMNS,
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: privileges
    }).map((problem) => problem.message);
  }

  test("`hard_delete` on a table with DELETE revoked is refused", () => {
    const problems = runWith({ ...VALID, erasure: "hard_delete" }, READ_ONLY);

    expect(problems.join(" ")).toContain("DELETE");
    // …and it warns against the tempting fix, which would undo an ADR's control.
    expect(problems.join(" ")).toContain("membatalkan");
  });

  test("`anonymize` on a read-only table is refused too", () => {
    const problems = runWith({ ...VALID, erasure: "anonymize" }, READ_ONLY);

    expect(problems.join(" ")).toContain("UPDATE");
  });

  test("the two answers that write NOTHING are allowed on a read-only table", () => {
    // This is the correction those two MFA descriptors took: severance is both
    // truthful and executable where a write is not.
    expect(
      runWith({ ...VALID, erasure: "severed_with_subject_row" }, READ_ONLY)
    ).toEqual([]);
    expect(
      runWith(
        {
          ...VALID,
          erasure: "retain_under_obligation",
          exportable: true
        },
        READ_ONLY
      )
    ).toEqual([]);
  });

  test("the GRANT/REVOKE replay reads the REAL migrations correctly", () => {
    // Order matters: `sql/114` grants on the principal tables and revokes on
    // the retired tenant-scoped ones. A parser that ignored order, or that
    // matched the wrong role, would answer the opposite.
    const privileges = parseAppRolePrivileges(readMigrations());

    expect(privileges.get("awcms_identity_mfa_factors")?.has("DELETE")).toBe(
      false
    );
    expect(privileges.get("awcms_identity_mfa_factors")?.has("SELECT")).toBe(
      true
    );
    expect(privileges.get("awcms_principal_mfa_factors")?.has("DELETE")).toBe(
      true
    );
    // A table no migration ever mentions is ABSENT from the map, and absent
    // means "holds the blanket grant" — which the caller resolves to all four.
    // Modelling absence as "no privileges" would make this gate refuse every
    // ordinary erasure in the schema.
    expect(privileges.has("awcms_sessions")).toBe(false);
  });
});

describe("the severance chain is checked, not assumed", () => {
  test("`severed_with_subject_row` is refused when nothing anonymises identities", () => {
    // The dependency runs the wrong way for review to catch: change
    // `identity_access.identities` and ~90 descriptors elsewhere quietly become
    // a no-op, with no edit anywhere near the tables they broke.
    const problems = findSubjectRegistryProblems({
      modules: [
        {
          key: "m",
          subjectData: [{ ...SEVERANCE_ANCHOR, erasure: "hard_delete" }, VALID]
        }
      ],
      columns: COLUMNS,
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: PRIVILEGES
    });

    expect(problems.map((problem) => problem.message).join(" ")).toContain(
      "Rantai yang dirujuknya putus"
    );
  });
});

describe("ownership and uniqueness", () => {
  test("a descriptor declared by the wrong module is refused", () => {
    expect(run([VALID], "other").join(" ")).toContain(
      "dideklarasikan oleh modul"
    );
  });

  test("two descriptors for one table are refused (ADR-0013 §6)", () => {
    const problems = run([VALID, { ...VALID, key: "m.things_again" }]);

    expect(problems.join(" ")).toContain("menjawab sekali");
  });

  test("a rationale too short to be a reason is refused", () => {
    expect(run([{ ...VALID, rationale: "because" }]).join(" ")).toContain(
      "beralasan sungguhan"
    );
  });
});

/**
 * ADR-0142, Issue #985. A table that reaches the subject through a parent row.
 * Every defect below is silent at runtime: a join over a column that is not a
 * foreign key to the parent reads zero rows (or the wrong ids), and the report
 * still signs as complete.
 */
describe("`subjectVia` (ADR-0142) is proved, not trusted", () => {
  const CHILD: SubjectDataDescriptor = {
    key: "m.child_things",
    tableName: "awcms_child_things",
    ownerModuleKey: "m",
    subjectColumns: [],
    subjectVia: {
      column: "thing_id",
      parentKey: "m.things",
      parentColumns: ["tenant_user_id"]
    },
    exportable: true,
    erasure: "retain_under_obligation",
    rationale:
      "rows of a thing, reached through the parent row that names the person"
  };

  test("a correct join passes", () => {
    expect(run([VALID, CHILD])).toEqual([]);
  });

  test("subjectVia together with subjectColumns is refused (the stamp leak)", () => {
    const problems = run([
      VALID,
      {
        ...CHILD,
        subjectColumns: [{ column: "created_by", references: "tenant_user" }]
      }
    ]);
    expect(problems.join("\n")).toContain("`subjectVia` DAN `subjectColumns`");
  });

  test("erasure may not follow the join", () => {
    for (const erasure of [
      "anonymize",
      "hard_delete",
      "severed_with_subject_row"
    ] as const) {
      expect(
        run([
          VALID,
          { ...CHILD, erasure, anonymizedColumns: ["created_by"] }
        ]).join("\n")
      ).toContain("TIDAK mengikuti join");
    }
  });

  test("only a module's own eraser may delete the rows a join finds (#2402)", () => {
    const eraser = {
      alsoWrites: [],
      blockedBy: async () => null,
      erase: async () => ({ rowsAffected: {}, notReached: [] })
    };
    // The runtime role has no DELETE here: the eraser's own function does it.
    const appendOnly = new Map([
      ["awcms_things", ALL_PRIVILEGES],
      ["awcms_child_things", new Set(["SELECT", "INSERT"])],
      ["awcms_identities", ALL_PRIVILEGES]
    ]);

    const owner = "hr_workforce";
    const parent = {
      ...VALID,
      key: `${owner}.things`,
      ownerModuleKey: owner
    };
    const listed = {
      ...CHILD,
      key: JOINED_ERASURE_KEYS[0]!,
      ownerModuleKey: owner,
      subjectVia: { ...CHILD.subjectVia!, parentKey: parent.key },
      erasure: "hard_delete",
      eraser
    } as const;

    const problems = (descriptor: SubjectDataDescriptor) =>
      findSubjectRegistryProblems({
        modules: [
          { key: "m", subjectData: [SEVERANCE_ANCHOR] },
          { key: owner, subjectData: [parent, descriptor] }
        ],
        columns: COLUMNS,
        foreignKeys: FOREIGN_KEYS,
        appRolePrivileges: appendOnly
      }).map((problem) => problem.message);

    expect(JOINED_ERASURE_KEYS).toEqual([
      "hr_workforce.attendance_location_evidence"
    ]);
    expect(problems(listed)).toEqual([]);
    // Another table needs a decision of its own.
    expect(
      problems({ ...listed, key: `${owner}.child_things` }).join("\n")
    ).toContain("TIDAK mengikuti join");

    for (const erasure of [
      "anonymize",
      "severed_with_subject_row",
      "status_transition_then_purge",
      "retain_under_obligation"
    ] as const) {
      expect(
        problems({
          ...listed,
          erasure,
          anonymizedColumns: ["created_by"]
        }).join("\n")
      ).toMatch(/TIDAK mengikuti join|declares an `eraser`/);
    }
  });

  test("a join column that is not a foreign key to the parent is refused", () => {
    const problems = run([
      VALID,
      { ...CHILD, subjectVia: { ...CHILD.subjectVia!, column: "created_by" } }
    ]);
    expect(problems.join("\n")).toContain("harus berupa foreign key ke");
  });

  test("a join column the table does not have is refused", () => {
    const problems = run([
      VALID,
      { ...CHILD, subjectVia: { ...CHILD.subjectVia!, column: "nope_id" } }
    ]);
    expect(problems.join("\n")).toContain("tidak ada di");
  });

  test("an unknown parent is refused", () => {
    const problems = run([
      VALID,
      { ...CHILD, subjectVia: { ...CHILD.subjectVia!, parentKey: "m.ghost" } }
    ]);
    expect(problems.join("\n")).toContain("bukan deskriptor subjek");
  });

  test("a parent column the parent did not declare as a subject column is refused", () => {
    const problems = run([
      VALID,
      {
        ...CHILD,
        subjectVia: { ...CHILD.subjectVia!, parentColumns: ["identity_id"] }
      }
    ]);
    expect(problems.join("\n")).toContain("tidak dideklarasikan");
  });

  test("an empty parentColumns list is refused", () => {
    const problems = run([
      VALID,
      { ...CHILD, subjectVia: { ...CHILD.subjectVia!, parentColumns: [] } }
    ]);
    expect(problems.join("\n")).toContain("parentColumns");
  });

  test("the path is one hop: a parent that itself uses subjectVia is refused", () => {
    const grandchild: SubjectDataDescriptor = {
      ...CHILD,
      key: "m.grandchild_things",
      tableName: "awcms_things",
      subjectVia: { ...CHILD.subjectVia!, parentKey: "m.child_things" }
    };
    const problems = run([
      CHILD,
      { ...grandchild, key: "m.grandchild_things" }
    ]);
    expect(problems.join("\n")).toContain("satu lompatan");
  });

  describe("the planner", () => {
    const parent: SubjectDataDescriptor = {
      ...VALID,
      subjectColumns: [
        { column: "tenant_user_id", references: "tenant_user" },
        { column: "created_by", references: "tenant_user" }
      ]
    };
    const ids = {
      tenantId: "t",
      tenantUserId: "tu",
      identityId: "id",
      profileId: "pr"
    };

    test("binds ONLY the named parent columns, never the parent's actor stamps", () => {
      const plan = buildSubjectPlan([parent, CHILD], ids);
      const entry = plan.entries.find((e) => e.key === "m.child_things");

      expect(entry?.matches).toEqual([]);
      expect(entry?.via?.parentMatches).toEqual([
        { column: "tenant_user_id", value: "tu", match: "equals" }
      ]);
      expect(plan.exportEntries.map((e) => e.key)).toContain("m.child_things");
    });

    test("an unresolvable parent drops the entry rather than reading the whole table", () => {
      const plan = buildSubjectPlan([CHILD], ids);
      expect(plan.entries).toEqual([]);
    });

    test("erasureTargets contains a join entry only when its own eraser deletes it", () => {
      const eraser = {
        alsoWrites: [],
        blockedBy: async () => null,
        erase: async () => ({ rowsAffected: {}, notReached: [] })
      };
      const targeted = (planted: Partial<SubjectDataDescriptor>) =>
        erasureTargets(
          buildSubjectPlan([parent, { ...CHILD, ...planted }], ids)
        ).some((entry) => entry.key === "m.child_things");

      expect(targeted({ erasure: "hard_delete" })).toBe(false);
      expect(targeted({ erasure: "anonymize", eraser })).toBe(false);
      expect(targeted({ erasure: "retain_under_obligation", eraser })).toBe(
        false
      );
      expect(targeted({ erasure: "hard_delete", eraser })).toBe(true);
    });
  });
});

describe("against the real schema and the real registry", () => {
  const migrations = readMigrations();
  const columns = parseTableColumns(migrations);
  const foreignKeys = parseForeignKeyTargets(migrations);

  test("every shipped descriptor resolves against sql/", () => {
    const problems = findSubjectRegistryProblems({
      modules: listModules().map((module) => ({
        key: module.key,
        subjectData: module.subjectData ?? []
      })),
      columns,
      foreignKeys,
      appRolePrivileges: parseAppRolePrivileges(migrations)
    });

    expect(problems).toEqual([]);
  });

  test("the parser found real tables, so the check above is not vacuous", () => {
    expect(columns.get("awcms_tenant_users")?.has("identity_id")).toBe(true);
    expect(foreignKeys.get("awcms_sessions.identity_id")).toBe(
      "awcms_identities"
    );
  });
});

describe("a descriptor that WRITES must classify its columns (Issue #1834, contract 4.22.0)", () => {
  // The executor used to OR every column, so erasing the person who last edited
  // a supplier overwrote the SUPPLIER's name and erasing whoever invited a
  // colleague destroyed the colleague's login and token.
  const WRITER: SubjectDataDescriptor = {
    ...VALID,
    erasure: "hard_delete"
  };

  test("a writing descriptor with an UNCLASSIFIED column is refused", () => {
    const problems = run([
      {
        ...WRITER,
        subjectColumns: [
          { column: "tenant_user_id", references: "tenant_user" }
        ]
      }
    ]);

    expect(problems.join(" ")).toContain("tidak diklasifikasikan");
    expect(problems.join(" ")).toContain("`tenant_user_id`");
  });

  test("a writing descriptor whose columns are ALL actor stamps is refused", () => {
    const problems = run([
      {
        ...WRITER,
        subjectColumns: [
          { column: "tenant_user_id", references: "tenant_user", kind: "actor" }
        ]
      }
    ]);

    expect(problems.join(" ")).toContain("semua kolom subjeknya");
  });

  test("every writing mode is held to it, not only hard_delete", () => {
    for (const erasure of [
      "anonymize",
      "hard_delete",
      "status_transition_then_purge"
    ] as const) {
      const problems = run([
        {
          ...VALID,
          erasure,
          anonymizedColumns:
            erasure === "anonymize" ? ["created_by"] : undefined,
          subjectColumns: [
            { column: "tenant_user_id", references: "tenant_user" }
          ]
        }
      ]);

      expect(problems.join(" ")).toContain("tidak diklasifikasikan");
    }
  });

  test("a writing descriptor with one subject and one actor column passes, and a non-writing one needs no classification", () => {
    expect(
      run([
        {
          ...WRITER,
          subjectColumns: [
            {
              column: "tenant_user_id",
              references: "tenant_user",
              kind: "subject"
            },
            { column: "identity_id", references: "identity", kind: "actor" }
          ]
        }
      ])
    ).toEqual([]);

    // Since 4.23.0 a descriptor that does not write is held to it only when it
    // is EXPORTED (below).
    expect(
      run([
        {
          ...VALID,
          exportable: false,
          subjectColumns: [
            { column: "tenant_user_id", references: "tenant_user" }
          ]
        }
      ])
    ).toEqual([]);
  });
});

describe("an EXPORTABLE descriptor must classify its columns too (Issue #1845, contract 4.23.0)", () => {
  // An actor-only row is exported as metadata, so an unclassified column is a
  // decision nobody made: the executor reads it as `actor` (fail-closed) and
  // this gate keeps that from shrinking a person's own data unnoticed.
  test("an exportable descriptor with an UNCLASSIFIED column is refused", () => {
    const problems = run([
      {
        ...VALID,
        subjectColumns: [
          { column: "tenant_user_id", references: "tenant_user" }
        ]
      }
    ]);

    expect(problems.join(" ")).toContain("`exportable: true`");
    expect(problems.join(" ")).toContain("tidak diklasifikasikan");
  });

  test("a non-exportable, non-writing descriptor is not held to it", () => {
    expect(
      run([
        {
          ...VALID,
          exportable: false,
          subjectColumns: [
            { column: "tenant_user_id", references: "tenant_user" }
          ]
        }
      ])
    ).toEqual([]);
  });

  test("an `actorRowColumns` entry the table does not have is refused", () => {
    const problems = run([{ ...VALID, actorRowColumns: ["no_such_column"] }]);

    expect(problems.join(" ")).toContain("`no_such_column`");
  });

  function withColumn(column: string): string[] {
    const columns = new Map(COLUMNS);
    columns.set(
      "awcms_things",
      new Set([...COLUMNS.get("awcms_things")!, column])
    );

    return findSubjectRegistryProblems({
      modules: [
        {
          key: "m",
          subjectData: [
            SEVERANCE_ANCHOR,
            { ...VALID, actorRowColumns: [column] }
          ]
        }
      ],
      columns,
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: PRIVILEGES
    }).map((problem) => problem.message);
  }

  test("an `actorRowColumns` entry that is not a kind/category column, or is named like personal data, is refused", () => {
    for (const column of [
      "display_name",
      "login_identifier",
      "note",
      "reason",
      "token_hash",
      "email_type_note",
      "tenant_user_id",
      "contact_name_type"
    ]) {
      expect(withColumn(column).join(" ")).toContain("bukan kolom jenis");
    }
  });

  test("the only free-text actor-row column allowed is the machine credential's label, by EXACT key (Issue #1845)", () => {
    // Pinned as a list: a new exception is a decision with its own record, and
    // the next table with a `name` column must not inherit this one.
    expect([...ACTOR_ROW_COLUMN_EXCEPTIONS.keys()]).toEqual([
      "identity_access.machine_credentials.name"
    ]);

    const columns = new Map(COLUMNS);
    columns.set(
      "awcms_things",
      new Set([...COLUMNS.get("awcms_things")!, "name", "display_name"])
    );
    const problemsFor = (key: string, column: string): string =>
      findSubjectRegistryProblems({
        modules: [
          {
            key: key.split(".")[0]!,
            subjectData: [
              SEVERANCE_ANCHOR,
              {
                ...VALID,
                key,
                ownerModuleKey: key.split(".")[0]!,
                actorRowColumns: [column]
              }
            ]
          }
        ],
        columns,
        foreignKeys: FOREIGN_KEYS,
        appRolePrivileges: PRIVILEGES
      })
        .map((problem) => problem.message)
        // The anchor descriptor of this fixture belongs to another module; only
        // what is said about `actorRowColumns` is under test here.
        .filter((message) => message.includes("actorRowColumns"))
        .join(" ");

    // The exception names ONE descriptor and ONE column ...
    expect(problemsFor("identity_access.machine_credentials", "name")).toBe("");
    expect(
      problemsFor("identity_access.machine_credentials", "display_name")
    ).toContain("bukan kolom jenis");
    // ... and is not inherited by another descriptor with the same column.
    expect(problemsFor("m.things", "name")).toContain("bukan kolom jenis");
  });

  test("kind/category columns pass", () => {
    for (const column of [
      "profile_type",
      "status",
      "event_version",
      "aggregate_id",
      "producer_module"
    ]) {
      expect(withColumn(column)).toEqual([]);
    }
  });

  test("an `actorRowColumns` entry that is also redacted is refused", () => {
    const problems = run([
      {
        ...VALID,
        redactedColumns: ["tenant_user_id"],
        actorRowColumns: ["tenant_user_id"]
      }
    ]);

    expect(problems.join(" ")).toContain("actorRowColumns");
    expect(problems.join(" ")).toContain("redactedColumns");
  });
});

describe("a module's own eraser (#2341)", () => {
  const eraser = (...alsoWrites: string[]) => ({
    alsoWrites,
    blockedBy: async () => null,
    erase: async () => ({ rowsAffected: {}, notReached: [] })
  });
  const writing: SubjectDataDescriptor = {
    ...VALID,
    erasure: "anonymize",
    anonymizedColumns: ["name"]
  };
  const check = (
    descriptor: SubjectDataDescriptor,
    privileges: string[] = ["SELECT", "UPDATE"],
    otherModule = "m"
  ) =>
    findSubjectRegistryProblems({
      modules: [
        { key: "m", subjectData: [SEVERANCE_ANCHOR, descriptor] },
        {
          key: otherModule === "m" ? "unused" : otherModule,
          subjectData: []
        },
        {
          key: otherModule,
          subjectData: [
            {
              ...VALID,
              key: `${otherModule}.more`,
              tableName: "awcms_more",
              ownerModuleKey: otherModule
            }
          ]
        }
      ],
      columns: new Map([
        ["awcms_things", new Set(["tenant_id", "tenant_user_id", "name"])],
        ["awcms_more", new Set(["tenant_id", "tenant_user_id"])],
        ["awcms_identities", COLUMNS.get("awcms_identities")!]
      ]),
      foreignKeys: FOREIGN_KEYS,
      appRolePrivileges: new Map([
        ["awcms_things", ALL_PRIVILEGES],
        ["awcms_more", new Set(privileges)],
        ["awcms_identities", ALL_PRIVILEGES]
      ])
    })
      .map((problem) => problem.message)
      .filter((message) => message.includes("eraser"));

  test("another table of the same module that the runtime role may update is accepted", () => {
    expect(check({ ...writing, eraser: eraser("m.more") })).toEqual([]);
  });

  test("on a table that names the person itself, it only adds to `anonymize`", () => {
    for (const erasure of [
      "severed_with_subject_row",
      "hard_delete"
    ] as const) {
      expect(
        check({ ...VALID, erasure, eraser: eraser() }).join(" ")
      ).toContain("only `anonymize`");
    }
  });

  test("an unknown key, its own key and a table of another module are refused", () => {
    for (const [key, owner] of [
      ["m.nothing", "m"],
      ["m.things", "m"],
      ["other.more", "other"]
    ] as const) {
      expect(
        check({ ...writing, eraser: eraser(key) }, undefined, owner).join(" ")
      ).toContain("not another descriptor of the same module");
    }
  });

  test("a table the runtime role may not update is refused", () => {
    expect(
      check({ ...writing, eraser: eraser("m.more") }, ["SELECT"]).join(" ")
    ).toContain("may not UPDATE");
  });
});
