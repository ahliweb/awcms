/**
 * `bun test` preload (see `bunfig.toml`).
 *
 * The web process installs the descriptor source in `src/middleware.ts`. A test
 * that calls a route handler directly never goes through the middleware, and
 * the public-form challenge seam is fail-closed without a source (ADR-0164,
 * Issue #1353): "no source" must not mean "no challenge". Installing it once
 * here gives every such test the composition root it stands in for, so none
 * needs a per-file edit. A test that wants to prove the no-source behaviour
 * uninstalls it itself and puts it back.
 */
import { randomBytes } from "node:crypto";

import { listModules } from "../src/modules";
import { installExtensionPointSource } from "../src/modules/_shared/extension-point-source";
import { installEmailRecipientRingFromEnv } from "../src/modules/email/domain/email-recipient-ring-env";

installExtensionPointSource(listModules);

/**
 * The same for the email recipient-hash ring (ADR-0179, Issue #1663): the
 * outbox, the suppression list and the provider-event intake refuse to hash a
 * recipient without a ring, and only a composition root installs its source.
 * Installing it here, with a random per-process ring when the environment
 * carries none, gives every test that enqueues mail the composition root it
 * stands in for. A test that proves the no-ring behaviour deletes the variable
 * (or uninstalls the source) itself and puts it back. The key is generated at
 * run time, never a committed literal (a ring must not read as a placeholder).
 */
process.env.EMAIL_RECIPIENT_HASH_KEYS ??= `k1:${randomBytes(32).toString("base64")}`;
installEmailRecipientRingFromEnv();

/**
 * A setup token in the developer's own `.env` would refuse the setup call of
 * every suite that starts from an empty database. The suite about the token
 * passes its own environment.
 */
delete process.env.SETUP_BOOTSTRAP_TOKEN;
