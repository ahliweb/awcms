---
"awcms": minor
---

feat(modules): registry order declared on the descriptor (#1465, epic #1356). New optional `ModuleDescriptor.registerAfter` (the key of the module this one follows; module contract 4.14.0). `src/modules/index.ts` now builds the base registry from a positional list plus an `anchoredModules` list whose array order is irrelevant, resolved by the pure, non-throwing `orderByRegisterAfter` (`_shared/module-registry-order.ts`). `modules:dag:check` also fails on an unknown anchor, a self anchor, a blank anchor or a cycle. `telegram_engagement`, `crm_follow_up` and `omnichannel_inbox` moved to descriptor-declared order; `listModules()` and `listBaseModules()` are identical to before (verified). A registry that declares nothing keeps its positional order.
