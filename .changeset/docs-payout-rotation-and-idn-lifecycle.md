---
"awcms": patch
---

Documentation: the payout account key rotation is now two steps. The new key is first deployed as the second entry of `HR_PAYOUT_ENCRYPTION_KEYS` (the first key still writes), so every process can read rows under it; only then is it moved to the first place and the rekey runs. The data-lifecycle reason for the IDN administrative regions dataset table now also covers rejected imports (one row per imported file and one per rejected file).
