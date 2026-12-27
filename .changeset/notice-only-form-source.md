---
"awcms": minor
---

feat(website-engagement): a form source can show a notice instead of asking for consent (#2379). `consentMode` of a source is `consent` (the default, with today's rules) or `notice`. A contact or lead from a `notice` source needs the version of the notice and no purpose, and its record never says that the visitor consented to be answered. `marketing_follow_up` still needs its own box in both modes. `consent.mode` is new in the admin API and in `awcms.website_engagement.submission.received`. A lead intake rule whose legal basis is `consent` makes no lead from a `notice` submission and logs a warning; give such a rule the basis that applies before you switch its source. Migrations `sql/1050` and `sql/1051` add the setting and change no stored submission.
