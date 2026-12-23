---
"awcms": patch
---

fix(admin): buttons beside each other no longer touch (Issue #2268). On 18 screens, among them the forms for leads, pipelines and ad placements and the tables of supplier identifiers and erasure requests, two buttons such as "Create lead" and "Cancel" stood edge to edge. They now stand 8 px apart, and a test fails on a new pair without a distance. On a phone the buttons of six table columns stand below each other, under the name of the column. The design guide now says where the main button of a form stands: first, as it already did in every form.
