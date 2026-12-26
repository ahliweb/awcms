---
"awcms": minor
---

feat(channel-accounts): a job that replies can use an account's access token, under its own database role (#2333)

`ChannelReplyCredentialPort.resolveReplyCredential` (capability `channel_account` 1.7.0) returns the access token of one connected Facebook Page or Instagram professional account whose `reply` capability is granted, or a reason without a value. It works only on a connection that logged in as the new role `awcms_channel_reply` (`sql/1005`). The role has no LOGIN and nothing uses it yet: the module that sends replies brings its own job.

Operators: `security:readiness` probes the new role. If its login is not a superuser, grant it membership of `awcms_channel_reply`, as for the other dedicated roles; otherwise a production readiness run fails on the skipped probe.
