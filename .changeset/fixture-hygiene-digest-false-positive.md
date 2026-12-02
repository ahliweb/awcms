---
"awcms": patch
---

The contract fixture pack hygiene scan no longer reports a whole SHA-256 digest
(such as `contractSha256`) as a NIK-shaped number when the hash happens to
contain a run of 16 decimal digits.
