---
"awcms": patch
---

fix(email,push): re-claiming an expired `sending` lease now counts as a failed attempt (Issue #1985). The claim statements of the email dispatcher (deployment lane and tenant-sender lanes) and the push dispatcher increment `retry_count` when the row was `sending`, like the WhatsApp and Telegram dispatchers already do. A re-claimed row whose counter has reached `EMAIL_SEND_MAX_RETRIES` or `PUSH_SEND_MAX_RETRIES` is failed with `LEASE_EXPIRED_RETRY_CAP` without being sent, so a message that kills its worker between claim and finalize no longer crash-loops the dispatcher or risks repeated duplicate sends. The attempt number moves with the counter, so it stays unique per message. Backoff is unchanged. A tripwire test covers every lease-based dispatcher.
