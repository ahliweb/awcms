---
"awcms": minor
---

feat(channel-accounts): a job that replies can use an account's access token, under its own database role (#2333)

`ChannelReplyCredentialPort.resolveReplyCredential` (capability `channel_account` 1.7.0) returns the access token of one connected Facebook Page or Instagram professional account whose `reply` capability is granted, or a reason without a value. It works only on a connection that logged in as the new role `awcms_channel_reply` (`sql/1005`). The role has no LOGIN and nothing uses it yet: the module that sends replies brings its own job.

Operators: `security:readiness` probes the new role. A production run needs a superuser connection, as before, and then there is nothing to do. For a run outside production with another login, see the upgrade note in `docs/awcms/deploy-coolify.md`: the grant alone, without `SECURITY_READINESS_DEDICATED_ROLE_MEMBERS`, is reported as a critical finding.
