---
"awcms": patch
---

fix(admin): the first cell of a row shows its value as it is stored, and the keyboard reaches every table box (#2298, #2299)

- On 16 admin screens the first cell of a row was shown in capitals: the template key `system.ops_alert` read `SYSTEM.OPS_ALERT`. It now shows what is stored, in bold.
- Eight boxes that scroll a wide table sideways had no name for a screen reader, and in Chrome Tab skipped the five whose tables hold buttons, links or fields. Tab now stops at all eight. They are on the dashboard and on Account, Comments, Push notifications and Sidebar menu.
