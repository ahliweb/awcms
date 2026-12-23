---
"awcms": patch
---

fix(admin): saving an ad or a homepage section no longer moves its schedule (#2278). Both forms showed the start and end time in UTC and read them back as the reader's own time, so every save moved them by the reader's offset: from Jakarta, seven hours earlier each time. The forms now show the reader's own time, and a time that nobody touched is saved exactly as it was. Schedules that earlier saves moved are not corrected; check the ones that matter.
