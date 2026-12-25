---
"awcms": patch
---

fix(admin): a badge does not touch what is beside it, and two small lines of a legal hold are easier to press (#2252, #2262)

- On 21 admin screens a status badge touched the code, text, badge or button beside it. The two now stand apart.
- Three buttons touched the field or the name before them: "Simulate" on Access policies, "Save" in a row of Inventory, and "Restore" in the deleted pools of Booking resources, where the buttons of two rows touched as well. The fields of the simulation form also stand apart from their labels now.
- "Reason" and "Release" below a legal hold were 21 pixels high, too small to press safely with a finger. They are now 25.
