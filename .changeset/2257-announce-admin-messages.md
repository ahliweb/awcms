---
"awcms": patch
---

fix(admin): screen readers announce eleven messages that they used to skip (Issue #2257). Ten error messages and one success message on the advertisements, homepage, institutions, blog settings, media and sidebar menu screens appeared without a live role, so somebody who cannot see the screen pressed a button and heard nothing, also when the action failed. The same goes for "No screen matches that." in the command palette on every admin screen. A new test refuses a message without a role. An error box on the newsletter screen that nothing used is gone.
