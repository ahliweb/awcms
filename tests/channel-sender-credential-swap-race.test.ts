/**
 * Audit M2 of PR #1777 (ADR-0174 slice S3, Issue #1473): the token refresh
 * swap DELETES the old access ciphertext in the statement that repoints the
 * connection. The dispatcher reads the connection (`access_secret_id`) and the
 * secret in two separate statements with no lock between them, so a swap that
 * commits between the two makes the secret of the pointer it just read vanish.
 *
 * Before the fix that was `SECRET_NOT_FOUND` -> `CREDENTIAL_UNAVAILABLE`, a
 * TERMINAL failure of a publish job on a perfectly healthy connection. The
 * credential adapter now re-reads the connection ONCE when an OAuth secret is
 * missing: a moved pointer resolves the NEW secret, and a secret that stays
 * missing HOLDS the job (`SECRET_STORE_UNAVAILABLE`, a hold reason), it does not
 * fail it. A secret that is missing for any other credential (an API token, a
 * device key) is still `CREDENTIAL_UNAVAILABLE`, as before.
 *
 * The real race (two committed transactions) is the integration file
 * `tests/integration/social-token-refresh.integration.test.ts`; this file
 * drives the exact statement interleaving through a scripted transaction.
 */
import { describe, expect, test } from "bun:test";

import { classifyAccountReason } from "../src/modules/social-publishing/domain/social-publish-retry";
import { createChannelSenderCredentialAdapter } from "../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import {
  SecretStoreError,
  type SecretStorePort
} from "../src/modules/channel-accounts/application/secret-store";

const TENANT = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const CONNECTION = "33333333-3333-4333-8333-333333333333";
const OLD_SECRET = "44444444-4444-4444-8444-444444444444";
const NEW_SECRET = "55555555-5555-4555-8555-555555555555";
const ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;

const account = (over: Record<string, unknown> = {}) => ({
  id: ACCOUNT,
  business_scope_type: null,
  business_scope_id: null,
  provider: "youtube",
  account_kind: "channel",
  external_id: "UC-channel-1",
  auth_mode: "oauth2",
  connection_id: CONNECTION,
  parent_account_id: null,
  secret_id: null,
  status: "connected",
  ...over
});

const connection = (accessSecretId: string | null, state = "active") => ({
  grant_state: state,
  access_secret_id: accessSecretId,
  expires_at: null
});

/**
 * A scripted transaction. Each read of the connection answers the next entry of
 * `connectionReads` (the last one repeats): that is how a swap that commits
 * "between two statements" is scripted.
 */
function scriptedTx(
  acc: Record<string, unknown>,
  connectionReads: Record<string, unknown>[]
): { tx: Bun.SQL; connectionReads: () => number } {
  let reads = 0;
  const tx = (async (strings: TemplateStringsArray) => {
    const text = strings.join("?");

    if (text.includes("FROM awcms_channel_accounts")) return [acc];
    if (text.includes("FROM awcms_channel_provider_connections")) {
      const answer =
        connectionReads[Math.min(reads, connectionReads.length - 1)];

      reads += 1;

      return [answer];
    }
    if (text.includes("FROM awcms_channel_account_capabilities")) {
      return [{ one: 1 }];
    }

    return [];
  }) as unknown as Bun.SQL;

  return { tx, connectionReads: () => reads };
}

/** A store that knows only `live` secrets; any other id is gone (deleted by the swap). */
function storeOf(live: Record<string, string>) {
  const asked: string[] = [];
  const store = {
    async resolve(
      _tx: Bun.SQL,
      input: { secretId: string; purpose: string; tenantId: string }
    ) {
      asked.push(input.secretId);

      const value = live[input.secretId];

      if (value === undefined) throw new SecretStoreError("SECRET_NOT_FOUND");

      return value;
    }
  } as unknown as SecretStorePort;

  return { store, asked };
}

const ask = (store: SecretStorePort, tx: Bun.SQL) =>
  createChannelSenderCredentialAdapter({
    store,
    env: ENV,
    now: () => new Date("2026-12-01T00:00:00Z")
  }).resolvePublishCredential(tx, { tenantId: TENANT, accountId: ACCOUNT });

describe("the dispatcher's credential read against a refresh swap (audit M2)", () => {
  test("the old secret deleted between the two reads resolves the NEW secret, not a terminal failure", async () => {
    // First read: the pointer the dispatcher saw. By the time the secret is
    // read the swap has committed: the old row is gone and a re-read shows the
    // new pointer.
    const { tx, connectionReads } = scriptedTx(account(), [
      connection(OLD_SECRET),
      connection(NEW_SECRET)
    ]);
    const { store, asked } = storeOf({ [NEW_SECRET]: "fresh-token" });

    expect(await ask(store, tx)).toEqual({
      ok: true,
      credential: "fresh-token"
    });
    expect(asked).toEqual([OLD_SECRET, NEW_SECRET]);
    expect(connectionReads()).toBe(2);
  });

  test("a secret that stays missing HOLDS the job; it never fails it", async () => {
    const { tx, connectionReads } = scriptedTx(account(), [
      connection(OLD_SECRET)
    ]);
    const { store, asked } = storeOf({});
    const result = await ask(store, tx);

    expect(result).toEqual({ ok: false, reason: "SECRET_STORE_UNAVAILABLE" });
    // Exactly ONE re-read, and the unchanged pointer is not asked for twice.
    expect(connectionReads()).toBe(2);
    expect(asked).toEqual([OLD_SECRET]);
    // The reason is one the dispatcher HOLDS on (it consumes no attempt).
    expect(
      classifyAccountReason(
        (result as { reason: "SECRET_STORE_UNAVAILABLE" }).reason
      )
    ).toEqual({ kind: "hold" });
  });

  test("the re-read is honest: a grant that ended meanwhile answers its own reason", async () => {
    const { tx } = scriptedTx(account(), [
      connection(OLD_SECRET),
      connection(OLD_SECRET, "revoked")
    ]);
    const { store } = storeOf({});

    expect(await ask(store, tx)).toEqual({
      ok: false,
      reason: "CONNECTION_NOT_ACTIVE"
    });
  });

  test("the re-read is bounded: a pointer that moves to another missing secret is followed once, then held", async () => {
    const { tx, connectionReads } = scriptedTx(account(), [
      connection(OLD_SECRET),
      connection(NEW_SECRET)
    ]);
    const { store, asked } = storeOf({});

    expect(await ask(store, tx)).toEqual({
      ok: false,
      reason: "SECRET_STORE_UNAVAILABLE"
    });
    expect(connectionReads()).toBe(2);
    expect(asked).toEqual([OLD_SECRET, NEW_SECRET]);
  });

  test("a missing secret of a NON-connection credential is unchanged: terminal CREDENTIAL_UNAVAILABLE", async () => {
    const { tx, connectionReads } = scriptedTx(
      account({
        auth_mode: "api_token",
        connection_id: null,
        secret_id: OLD_SECRET
      }),
      [connection(null)]
    );
    const { store, asked } = storeOf({});

    expect(await ask(store, tx)).toEqual({
      ok: false,
      reason: "CREDENTIAL_UNAVAILABLE"
    });
    expect(connectionReads()).toBe(0);
    expect(asked).toEqual([OLD_SECRET]);
  });
});
