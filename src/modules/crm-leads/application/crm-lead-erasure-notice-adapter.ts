import type { CrmLeadPort } from "../../_shared/ports/crm-lead-port";
import { createCrmLeadPortAdapter } from "./crm-lead-port-adapter";

export function createCrmLeadErasureNoticeAdapter(): CrmLeadPort {
  return createCrmLeadPortAdapter();
}
