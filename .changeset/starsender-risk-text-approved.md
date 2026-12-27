---
"awcms": patch
---

The StarSender risk text is approved and gets two lines: what passes through the gateway, and a confirmation of a legal basis, of the notice to recipients and of StarSender as a processor (#1142, ADR-0158).

- The text version is `starsender-2026-12-1`. An acknowledgement of an earlier version does not count, so each person is asked again.
- `POST /api/v1/channel-accounts/risk-acknowledgements` answers `503 PROVIDER_ADAPTER_DISABLED` unless `WHATSAPP_STARSENDER_ENABLED=true`, so a deployment with the adapter off records nothing.
- The adapter stays off by default.
