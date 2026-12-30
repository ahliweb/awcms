/**
 * The conversation sources this build knows (Issue #2322, ADR-0206): the two
 * channels of the inbox and what the composed modules declare in
 * `ModuleDescriptor.inboxConversationSources`.
 */
import { listModules } from "../../index";
import type { ModuleInboxConversationSource } from "../../_shared/inbox-source-contract";
import { SOURCE_KINDS } from "../domain/inbox-constants";

export type DeclaredInboxSource = ModuleInboxConversationSource & {
  moduleKey: string;
};

export function declaredInboxSources(): DeclaredInboxSource[] {
  return listModules().flatMap((module) =>
    (module.inboxConversationSources ?? []).map((source) => ({
      ...source,
      moduleKey: module.key
    }))
  );
}

/** Every value `source_kind` may be filtered by. */
export function knownSourceKinds(): string[] {
  return [
    ...SOURCE_KINDS,
    ...declaredInboxSources().map((source) => source.sourceKey)
  ];
}
