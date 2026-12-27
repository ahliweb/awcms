import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import { CRM_LEADS_LIFECYCLE_KEYS } from "../src/modules/crm-leads/application/lead-legal-hold";

describe("the holds a manual lead erasure asks about", () => {
  test("are every data lifecycle descriptor of crm_leads", () => {
    const registered = listModules()
      .flatMap((module) => module.dataLifecycle ?? [])
      .map((descriptor) => descriptor.key)
      .filter((key) => key.startsWith("crm_leads."));

    expect(CRM_LEADS_LIFECYCLE_KEYS.map(String).sort()).toEqual(
      registered.sort()
    );
  });
});
