---
"awcms": minor
---

feat(build): per-module client asset budget allowance summed by the gate (#1461, epic #1356). New optional descriptor field `clientAssetAllowance { appBytes, reason }` (module contract 4.11.0). `build:asset-budget:check` judges the APP audience against `APP_BUDGET_BYTES` plus the registered modules' allowances, under central per-module (12,000 B) and total (120,000 B) ceilings the descriptor cannot move; a non-integer, over-ceiling or reason-less declaration fails the gate and counts for nothing, and a sum over the ceiling counts for none. Reader, font and per-file budgets are unaffected. `website_engagement` (+5,360 B) and `omnichannel_inbox` (+1,996 B) now carry their own raises, and `APP_BUDGET_BYTES` fell by the same 7,356 B (406,995 -> 399,639), so the effective budget is unchanged.
