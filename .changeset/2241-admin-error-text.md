---
"awcms": patch
---

fix(admin): error messages in the admin are readable in the dark theme (Issue #2241). They used the red that is meant as a fill under white text, 3.81:1 where 4.5:1 is required, and use the red for text now, 5.80:1. The light theme looks the same. The icons on the dashboard cards moved to the colour for tinted backgrounds, because a new test refuses a fill colour as the colour of text or an icon in any stylesheet. The accessibility test in CI shows the hidden message boxes before it scans a screen.
