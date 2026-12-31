---
"awcms": patch
---

The scheduled purge of tax snapshots now also looks at the tax date, as the database does. Before, one snapshot dated far ahead of the day it was written would have made the purge of that tenant fail on every run, from about 2037. Such a snapshot now stays until its tax date is old enough, and the snapshots written after it wait with it. No snapshot is deleted earlier than before (#1447).
