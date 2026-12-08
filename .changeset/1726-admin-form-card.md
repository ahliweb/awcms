---
"awcms": minor
---

feat(admin-ui): create and edit forms of the System screens are titled form cards (Issue #1726). New `AdminFormCard` component: a card holding the heading, the fields and a footer with a short note on the left and the primary action on the right, in a main/aside grid whose aside explains the consequence of the action and which collapses to one column below 56rem (360 px included). Applied to invitations, machine credentials, partner registry, partners (engage and approve) and email suppression; the DOM ids of the forms and buttons are unchanged, so the page scripts and single-flight wiring are untouched. New strings are translated in English and Indonesian.
