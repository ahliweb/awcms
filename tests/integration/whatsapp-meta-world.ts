/**
 * Shared fixture for WhatsApp tests against PostgreSQL that need tenant-owned
 * Meta numbers: two numbers of tenant A on two WhatsApp Business Accounts, and
 * one of tenant B. Everything is the real code (enqueue, dispatcher as
 * `awcms_worker`, Meta adapter, signed webhook); only the network is a fake that
 * keeps what it received. Every id, token and secret is invented.
 */
import { createHmac } from "node:crypto";

import {
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  reassertRuntimeRoleLogins,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { parseChannelCallbackToken } from "../../src/modules/_shared/channel-webhook-token";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { createChannelSenderCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import {
  createKeyRingSecretStore,
  createWebhookSecretStore
} from "../../src/modules/channel-accounts/application/secret-store";
import {
  createChannelWebhookVerifierAdapter,
  createMetaWebhookSubscription
} from "../../src/modules/channel-accounts/application/webhook-subscription-directory";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { dispatchWhatsappQueue } from "../../src/modules/whatsapp-delivery/application/whatsapp-dispatch";
import { enqueueWhatsappMessage } from "../../src/modules/whatsapp-delivery/application/whatsapp-enqueue";
import { handleMetaWebhook } from "../../src/modules/whatsapp-delivery/application/whatsapp-meta-webhook";
import { parseRecipientHashKeys } from "../../src/modules/whatsapp-delivery/domain/whatsapp-recipient";
import type { WhatsappHttpClient } from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-http-client";
import { buildWhatsappSenderProvider } from "../../src/modules/whatsapp-delivery/infrastructure/whatsapp-sender-providers";

export const TENANT_A = "a2254000-0000-4000-8000-00000000000a";
export const TENANT_B = "a2254000-0000-4000-8000-00000000000b";
export const PHONE = "+6281234567890";
export const PHONE_DIGITS = "6281234567890";
export const APP_SECRET = "appsecret2254appsecret2254appsec";

const key = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 5) % 251)
  ).toString("base64");
const secretRing = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${key(17)}`
} as unknown as NodeJS.ProcessEnv);

if (!secretRing.ok) throw new Error(secretRing.reason);

const store = createKeyRingSecretStore(() => secretRing);

export const ENV = {
  WHATSAPP_ENABLED: "true",
  WHATSAPP_PROVIDER: "log",
  WHATSAPP_USER_ID_RECIPIENTS_ENABLED: "true",
  WHATSAPP_RECIPIENT_HASH_KEYS: `k1:${key(13)}`,
  WHATSAPP_RATE_PER_RECIPIENT_PER_HOUR: "1000",
  WHATSAPP_RATE_SECURITY_PER_RECIPIENT_PER_HOUR: "1000",
  WHATSAPP_RATE_PER_TENANT_PER_HOUR: "100000"
} as unknown as NodeJS.ProcessEnv;

const CHANNEL_ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const parsedRing = parseRecipientHashKeys(ENV);

if (!parsedRing.ok) throw new Error("recipient ring");

export const ring = parsedRing;
export const senders = createChannelAccountPortAdapter({ env: CHANNEL_ENV });
export const credentials = createChannelSenderCredentialAdapter({
  store,
  env: CHANNEL_ENV
});

// As the web process: the narrow read, never the table (sql/1340).
const verifier = createChannelWebhookVerifierAdapter({
  store: createWebhookSecretStore(() => secretRing),
  env: CHANNEL_ENV
});

export const inTenant = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

export type MetaNumber = {
  id: string;
  phoneNumberId: string;
  wabaAccountId: string;
  wabaId: string;
  token: string;
};

export type MetaWorld = {
  actorA: string;
  actorB: string;
  a1: MetaNumber;
  a2: MetaNumber;
  b1: MetaNumber;
};

async function seedActor(tenantId: string): Promise<string> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'fixture') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`fixture-${crypto.randomUUID()}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

/** A connected Meta number with its own token, on its own WhatsApp Business Account. */
export async function seedMetaNumber(
  tenantId: string,
  phoneNumberId: string,
  wabaId: string
): Promise<MetaNumber> {
  const admin = getAdminSql();
  const waba = (await admin`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status)
    VALUES (${tenantId}, 'whatsapp_cloud', 'waba', ${wabaId}, 'waba',
            'api_token', 'connected')
    RETURNING id
  `) as { id: string }[];
  const wabaAccountId = waba[0]!.id;
  const token = `TOKEN-${phoneNumberId}`;
  const ref = await inTenant(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: "api_token",
      plaintext: token,
      createdBy: null
    })
  );
  const rows = (await admin`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, parent_account_id, secret_id)
    VALUES (${tenantId}, 'whatsapp_cloud', 'waba_phone_number',
            ${phoneNumberId}, ${`n-${phoneNumberId}`}, 'api_token',
            'connected', ${wabaAccountId}, ${ref.secretId})
    RETURNING id
  `) as { id: string }[];
  const id = rows[0]!.id;

  for (const capability of ["dm", "reply", "broadcast"]) {
    await admin`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind,
         evidence_ref, matrix_version, verified_at)
      VALUES (${tenantId}, ${id}, ${capability}, 'granted',
              'app_review_reference', 'evidence-1', ${PROVIDER_MATRIX_VERSION},
              now())
    `;
  }

  return { id, phoneNumberId, wabaAccountId, wabaId, token };
}

/** Two tenants and their numbers. Call after `resetDatabase`. */
export async function seedMetaWorld(): Promise<MetaWorld> {
  for (const [id, code] of [
    [TENANT_A, "wa-meta-a"],
    [TENANT_B, "wa-meta-b"]
  ] as const) {
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }

  return {
    actorA: await seedActor(TENANT_A),
    actorB: await seedActor(TENANT_B),
    a1: await seedMetaNumber(TENANT_A, "1110000000001", "2220000000001"),
    a2: await seedMetaNumber(TENANT_A, "1110000000002", "2220000000002"),
    b1: await seedMetaNumber(TENANT_B, "1110000000003", "2220000000003")
  };
}

/** What Meta shows for a template on one WhatsApp Business Account. */
export async function recordApproval(
  tenantId: string,
  wabaId: string,
  template: {
    name: string;
    category: "AUTHENTICATION" | "UTILITY" | "MARKETING";
    language?: string;
    status?: string;
  }
): Promise<void> {
  const language = template.language ?? "id";
  const status = template.status ?? "APPROVED";

  await getAdminSql()`
    INSERT INTO awcms_whatsapp_meta_templates
      (tenant_id, waba_external_id, template_name, language, category,
       provider_status, evidence_ref, source, last_event_at)
    VALUES (${tenantId}, ${wabaId}, ${template.name}, ${language},
            ${template.category}, ${status}, 'fixture', 'operator',
            now() - interval '1 hour')
    ON CONFLICT ON CONSTRAINT awcms_whatsapp_meta_templates_identity_key
    DO UPDATE SET category = EXCLUDED.category,
                  provider_status = EXCLUDED.provider_status
  `;
}

let sequence = 0;

export const nextKey = () => `wa-meta-${(sequence += 1)}`;

export type EnqueueInput = Parameters<typeof enqueueWhatsappMessage>[1];

export function enqueue(
  tenantId: string,
  input: Partial<EnqueueInput> & Pick<EnqueueInput, "templateKey">,
  options: Parameters<typeof enqueueWhatsappMessage>[2] = {}
) {
  return inTenant(tenantId, (tx) =>
    enqueueWhatsappMessage(
      tx,
      {
        tenantId,
        variables: {},
        recipient: { kind: "address", phone: PHONE },
        idempotencyKey: nextKey(),
        ...input
      },
      { env: ENV, senders, ...options }
    )
  );
}

export type MetaCall = {
  url: string;
  token: string;
  body: Record<string, unknown>;
};
export type MetaAnswer = Awaited<ReturnType<WhatsappHttpClient>>;

export const accepted = (n: number): MetaAnswer => ({
  ok: true,
  status: 200,
  body: JSON.stringify({ messages: [{ id: `wamid.T${n}` }] })
});

/** What the HTTP seam answers when the connection was lost after the request left. */
export const LOST: MetaAnswer = {
  ok: false,
  reason: "outbound request refused: request_failed"
};

export const metaError = (
  code: number,
  message = "refused",
  status = 400
): MetaAnswer => ({
  ok: true,
  status,
  body: JSON.stringify({ error: { code, message } })
});

/** The real adapter over a fake Meta that keeps every message it received. */
export function fakeMeta(
  answer: (n: number) => MetaAnswer | Promise<MetaAnswer> = accepted
) {
  const calls: MetaCall[] = [];
  const http: WhatsappHttpClient = async (url, request) => {
    calls.push({
      url,
      token: request.headers.Authorization!.replace(/^Bearer /, ""),
      body: JSON.parse(request.body) as Record<string, unknown>
    });

    return answer(calls.length);
  };

  return { calls, http };
}

/** One pass of the dispatcher as `awcms_worker`, `minutes` from now. */
export function dispatch(
  tenantId: string,
  http: WhatsappHttpClient,
  minutes = 0
) {
  return dispatchWhatsappQueue(getWorkerRoleSql(), tenantId, {
    env: ENV,
    senders,
    credentials,
    now: new Date(Date.now() + 1000 + minutes * 60_000),
    buildSenderProvider: (input) =>
      buildWhatsappSenderProvider({ ...input, http })
  });
}

export async function messageRow(id: string): Promise<Record<string, unknown>> {
  const rows = (await getAdminSql()`
    SELECT * FROM awcms_whatsapp_messages WHERE id = ${id}
  `) as Record<string, unknown>[];

  return rows[0]!;
}

export async function countRows(table: string): Promise<number> {
  const rows = (await getAdminSql().unsafe(
    `SELECT count(*)::int AS n FROM ${table}`
  )) as { n: number }[];

  return rows[0]!.n;
}

export const messageId = (result: { status: string }) => {
  if (result.status !== "queued") {
    throw new Error(`not queued: ${JSON.stringify(result)}`);
  }

  return (result as unknown as { messageId: string }).messageId;
};

/** The callback token of a signed webhook subscription of one number. */
export async function subscribe(
  tenantId: string,
  actor: string,
  number: MetaNumber
): Promise<string> {
  const created = await inTenant(tenantId, (tx) =>
    createMetaWebhookSubscription(
      tx,
      store,
      tenantId,
      actor,
      number.id,
      APP_SECRET
    )
  );

  if (created.outcome !== "created") throw new Error(created.outcome);

  return created.callbackToken;
}

/** Delivers one signed webhook with the given `messages` value to a number. */
export function deliverMetaWebhook(
  callbackToken: string,
  number: Pick<MetaNumber, "wabaId" | "phoneNumberId">,
  value: Record<string, unknown>,
  inboundHandlers?: Parameters<typeof handleMetaWebhook>[3]["inboundHandlers"]
) {
  const parsed = parseChannelCallbackToken(callbackToken);

  if (!parsed) throw new Error("token shape");

  const rawBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: number.wabaId,
        time: Math.floor(Date.now() / 1000),
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: number.phoneNumberId },
              ...value
            }
          }
        ]
      }
    ]
  });
  const signatureHeader = `sha256=${createHmac("sha256", APP_SECRET)
    .update(rawBody, "utf8")
    .digest("hex")}`;

  return handleMetaWebhook(
    getRuntimeSql(),
    parsed,
    { rawBody, signatureHeader },
    { verifier, ring, ...(inboundHandlers && { inboundHandlers }) }
  );
}

/** One text message a person wrote, `from` a number or `from_user_id` a user id. */
export const inboundText = (
  sender: { from: string } | { from_user_id: string }
) => ({
  messages: [
    {
      ...sender,
      id: `wamid.in-${crypto.randomUUID()}`,
      timestamp: String(Math.floor(Date.now() / 1000) - 60),
      type: "text",
      text: { body: "Hello" }
    }
  ]
});

/** The worker-role assertions are worth nothing when the role cannot log in. */
export async function requireWorkerRole(): Promise<void> {
  await reassertRuntimeRoleLogins();

  if (!workerRoleActivated) {
    throw new Error("awcms_worker is not provisioned or cannot log in.");
  }
}
