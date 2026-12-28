-- channel_accounts -- the PURPOSE of an authorization (Issue #2358, ADR-0205).
-- Forward-only.
--
-- ## Why
--
-- A provider grant carries a list of scopes. Until now a connection did not say
-- what it was authorized FOR, so one token could be asked to publish and to read
-- people's messages, and the role that publishes could read any social token whose
-- account carried a `publish` grant. From here on a connection is authorized for
-- ONE purpose:
--
--   * `publishing`    -- posts content (every connection that exists today);
--   * `conversation`  -- reads and answers messages and comments.
--
-- ## What this file does
--
-- 1. `purpose` on the OAuth states and on the connections, `publishing` by
--    default. Every existing row, and every row an instance of the previous
--    release still writes during a rollout, is therefore a publishing one.
-- 2. `initiated_session_id` on the states: the session that started the flow. The
--    callback is refused in any other session. A state written without it (one
--    that was open while this file ran, or one of the previous release) is
--    refused too: the person starts again. No foreign key, on purpose: a session
--    may be purged while its state still exists.
-- 3. Triggers, for EVERY role: a purpose never changes, the session of a state
--    never changes, and a connection names the purpose of the state it came from.
-- 4. The two row policies that show a token: the publisher's
--    (`awcms_social_dispatch`) requires `publishing`, the reply role's
--    (`awcms_channel_reply`) requires `conversation`. Nothing else in them
--    changes (sql/775, sql/1005).
-- 5. The column grants those policies and the jobs need. No new table privilege.
--
-- It connects no account and moves no status: that is a person's act.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER TABLE awcms_channel_oauth_states
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'publishing'
    CONSTRAINT awcms_channel_oauth_states_purpose_check
    CHECK (purpose IN ('publishing', 'conversation')),
  ADD COLUMN IF NOT EXISTS initiated_session_id uuid;

ALTER TABLE awcms_channel_provider_connections
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'publishing'
    CONSTRAINT awcms_channel_provider_connections_purpose_check
    CHECK (purpose IN ('publishing', 'conversation'));

COMMENT ON COLUMN awcms_channel_oauth_states.purpose IS
  'Issue #2358 / ADR-0205: what the person authorizes. Copied to the connection; never changes (trigger).';
COMMENT ON COLUMN awcms_channel_oauth_states.initiated_session_id IS
  'Issue #2358 / ADR-0205: the session that started the flow. The callback is refused in any other session, and when this is NULL. No foreign key: a session may be purged first.';
COMMENT ON COLUMN awcms_channel_provider_connections.purpose IS
  'Issue #2358 / ADR-0205: publishing or conversation. Decides which database role may read the token. Never changes (trigger).';

-- ---------------------------------------------------------------------------
-- The purpose is a property of the authorization, whoever writes the row.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION awcms_channel_oauth_state_origin_set_once()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.initiated_session_id IS DISTINCT FROM OLD.initiated_session_id THEN
    RAISE EXCEPTION
      'the purpose and the session of an OAuth state never change'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_oauth_states_origin_set_once
  ON awcms_channel_oauth_states;

CREATE TRIGGER awcms_channel_oauth_states_origin_set_once
  BEFORE UPDATE OF purpose, initiated_session_id ON awcms_channel_oauth_states
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_oauth_state_origin_set_once();

CREATE OR REPLACE FUNCTION awcms_channel_connection_purpose_set_once()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.purpose IS DISTINCT FROM OLD.purpose THEN
    RAISE EXCEPTION 'the purpose of a provider connection never changes'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_provider_connections_purpose_set_once
  ON awcms_channel_provider_connections;

CREATE TRIGGER awcms_channel_provider_connections_purpose_set_once
  BEFORE UPDATE OF purpose ON awcms_channel_provider_connections
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_connection_purpose_set_once();

-- The hand-off of the callback and the connections the token job derives from it
-- (sql/482) both name their state. The state is read with the writer's own
-- rights, so a state the writer cannot see is a refusal, not a pass.
CREATE OR REPLACE FUNCTION awcms_channel_connection_purpose_of_state()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
AS $function$
BEGIN
  IF NEW.oauth_state_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM awcms_channel_oauth_states s
       WHERE s.tenant_id = NEW.tenant_id
         AND s.id = NEW.oauth_state_id
         AND s.purpose = NEW.purpose
     ) THEN
    RAISE EXCEPTION
      'a provider connection has the purpose of the authorization it came from'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS awcms_channel_provider_connections_purpose_of_state
  ON awcms_channel_provider_connections;

CREATE TRIGGER awcms_channel_provider_connections_purpose_of_state
  BEFORE INSERT ON awcms_channel_provider_connections
  FOR EACH ROW
  EXECUTE FUNCTION awcms_channel_connection_purpose_of_state();

COMMENT ON FUNCTION awcms_channel_oauth_state_origin_set_once() IS
  'Issue #2358 / ADR-0205: refuses any change to the purpose or the session of an OAuth state, for every writer.';
COMMENT ON FUNCTION awcms_channel_connection_purpose_set_once() IS
  'Issue #2358 / ADR-0205: refuses any change to the purpose of a provider connection, for every writer.';
COMMENT ON FUNCTION awcms_channel_connection_purpose_of_state() IS
  'Issue #2358 / ADR-0205: a connection has the purpose of the OAuth state it names, for every writer.';

-- ---------------------------------------------------------------------------
-- Column grants. A policy is evaluated with the reader's own rights, so each
-- role whose policy names the purpose must be able to read it.
-- ---------------------------------------------------------------------------

-- The token jobs pick the connector by the purpose of the row, and copy it from
-- the hand-off to the connection of each Page.
GRANT SELECT (purpose) ON awcms_channel_oauth_states TO awcms_social_token;
GRANT SELECT (purpose), INSERT (purpose)
  ON awcms_channel_provider_connections TO awcms_social_token;

GRANT SELECT (purpose)
  ON awcms_channel_provider_connections TO awcms_social_dispatch;

-- The scheduled publication of an article queues social posts as the worker, and
-- asks first whether the account may publish. It still reads no social token.
GRANT SELECT (purpose)
  ON awcms_channel_provider_connections TO awcms_worker;

-- The scopes too: whether this token may be used for a message or a comment is
-- decided at each use from what the person granted.
GRANT SELECT (purpose, granted_scopes)
  ON awcms_channel_provider_connections TO awcms_channel_reply;

-- ---------------------------------------------------------------------------
-- The publisher sees publishing tokens only (sql/775 plus the purpose).
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS awcms_channel_secrets_social_dispatch_publish
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_social_dispatch_publish
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_social_dispatch
  USING (
    (
      purpose = 'provider_access_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_provider_connections c
        JOIN awcms_channel_accounts a
          ON a.tenant_id = c.tenant_id
         AND a.connection_id = c.id
         AND a.provider = c.provider
        JOIN awcms_channel_account_capabilities k
          ON k.tenant_id = a.tenant_id
         AND k.account_id = a.id
        WHERE c.tenant_id = awcms_channel_secrets.tenant_id
          AND c.access_secret_id = awcms_channel_secrets.id
          AND c.provider IN ('facebook', 'instagram')
          AND c.purpose = 'publishing'
          AND c.grant_state = 'active'
          AND a.deleted_at IS NULL
          AND a.status = 'connected'
          AND k.capability = 'publish'
          AND k.state = 'granted'
      )
    )
    OR (
      purpose = 'bot_token'
      AND EXISTS (
        SELECT 1
        FROM awcms_channel_accounts b
        JOIN awcms_channel_accounts ch
          ON ch.tenant_id = b.tenant_id
         AND ch.parent_account_id = b.id
        WHERE b.tenant_id = awcms_channel_secrets.tenant_id
          AND b.secret_id = awcms_channel_secrets.id
          AND b.provider = 'telegram'
          AND b.account_kind = 'bot'
          AND b.auth_mode = 'bot_token'
          AND b.deleted_at IS NULL
          AND b.status = 'connected'
          AND b.publish_authorized
          AND ch.provider = 'telegram'
          AND ch.account_kind = 'channel'
          AND ch.deleted_at IS NULL
          AND ch.status IN ('pending', 'connected', 'degraded')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- The reply role sees conversation tokens only (sql/1005 plus the purpose).
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS awcms_channel_secrets_channel_reply_token
  ON awcms_channel_secrets;

CREATE POLICY awcms_channel_secrets_channel_reply_token
  ON awcms_channel_secrets
  AS RESTRICTIVE
  FOR SELECT
  TO awcms_channel_reply
  USING (
    purpose = 'provider_access_token'
    AND EXISTS (
      SELECT 1
      FROM awcms_channel_provider_connections c
      JOIN awcms_channel_accounts a
        ON a.tenant_id = c.tenant_id
       AND a.connection_id = c.id
       AND a.provider = c.provider
      JOIN awcms_channel_account_capabilities k
        ON k.tenant_id = a.tenant_id
       AND k.account_id = a.id
      WHERE c.tenant_id = awcms_channel_secrets.tenant_id
        AND c.access_secret_id = awcms_channel_secrets.id
        AND c.purpose = 'conversation'
        AND c.grant_state = 'active'
        AND (c.expires_at IS NULL OR c.expires_at > now())
        AND (
          (a.provider = 'facebook' AND a.account_kind = 'page')
          OR (a.provider = 'instagram' AND a.account_kind = 'professional_account')
        )
        AND a.deleted_at IS NULL
        AND a.status = 'connected'
        AND k.capability = 'reply'
        AND k.state = 'granted'
    )
  );
