/**
 * What the `/admin/social-publishing` screens read, as functions (Issue #1634,
 * ADR-0157, ADR-0149).
 *
 * The screens call the SAME directory functions the API routes call
 * (`listPublications`, `fetchPublication`, `listRules`, `fetchSettings`) and the
 * `channel_accounts` visibility rule for account names. Keeping the chain here,
 * not inline in `.astro` frontmatter, lets a behavioural integration test run
 * the SAME code as a limited viewer instead of matching source text.
 *
 * Authorization of the entry itself stays with `loadAdminScreen`; these run only
 * after it allowed the page. The deployment switch is checked HERE, so it is
 * read only after authorization and an unauthorised caller learns nothing about
 * it (as the routes do: `503` only after the guard).
 *
 * ## What an account is called
 *
 * A job names its account by id. A viewer who may SEE that account (assignment
 * rule, bypass, business scope; `channel_accounts`' own function) is shown its
 * display name; for any other id the screen says "Another account". Nothing but
 * a name, the provider and the status leaves the registry; never a credential.
 */
import {
  isSocialPublishingEnabled,
  type PublicationState,
  type SOCIAL_PUBLISHING_MODULE_KEY
} from "../domain/social-publishing-constants";
import { socialAdapterRegistry } from "../infrastructure/social-adapter-registry";
import {
  loadVisibleAccounts,
  type VisibleAccount
} from "../infrastructure/channel-account-directory-loader";
import type {
  AccountAccessContext,
  AccountAccessGuard
} from "../infrastructure/channel-account-access-loader";
import {
  fetchPublication,
  listPublications,
  type JobView,
  type PublicationView
} from "./publication-directory";
import {
  fetchSettings,
  listRules,
  type PublishRuleView,
  type SocialPublishingSettings
} from "./settings-directory";

/** The screen's own guard, spelled out by each page as a literal. */
export type PublishingGuard = AccountAccessGuard & {
  moduleKey: typeof SOCIAL_PUBLISHING_MODULE_KEY;
};

/** `can()` of `loadAdminScreen`: the chokepoint, one boolean per probe. */
export type PublishingCan = (guard: PublishingGuard) => Promise<boolean>;

export type PublishingScreenContext = AccountAccessContext;

/** Two keyset pages of the API's own query: the bound of what a list loads. */
export const LOAD_PAGE_SIZE = 100;
export const LOAD_PAGE_LIMIT = 2;

/** The label of an account the viewer may not see. The screen translates it. */
export const UNSEEN_ACCOUNT = null;

export type AccountLabel = { name: string; provider: string };

/** id -> label for every account the viewer may see; absent = not visible. */
export function labelMap(
  accounts: readonly VisibleAccount[]
): Map<string, AccountLabel> {
  return new Map(
    accounts.map((account) => [
      account.id,
      { name: account.displayName, provider: account.provider }
    ])
  );
}

/** Providers that have a publish adapter in THIS deployment (fail closed: none until a connector is on). */
export function adapterProviders(): Set<string> {
  return new Set(socialAdapterRegistry.list().map((a) => a.provider));
}

export type PublicationsData =
  | { enabled: false; canPublish: boolean; canSeeRules: boolean }
  | {
      enabled: true;
      publications: PublicationView[];
      more: boolean;
      canPublish: boolean;
      canSeeRules: boolean;
    };

export async function loadPublications(input: {
  context: PublishingScreenContext;
  state: PublicationState | null;
  publishGuard: PublishingGuard;
  rulesReadGuard: PublishingGuard;
  can: PublishingCan;
}): Promise<PublicationsData> {
  const { context, can } = input;
  // Asked before the deployment switch, so the entry links stay reachable on a
  // deployment where the module is off (the screens then say so).
  const canPublish = await can(input.publishGuard);
  const canSeeRules = await can(input.rulesReadGuard);

  if (!isSocialPublishingEnabled()) {
    return { enabled: false, canPublish, canSeeRules };
  }

  const publications: PublicationView[] = [];
  let cursor: string | null = null;
  let more = false;

  // One awaited query at a time: `tx` is one connection.
  for (let page = 0; page < LOAD_PAGE_LIMIT; page += 1) {
    const result = await listPublications(context.tx, context.tenantId, {
      limit: LOAD_PAGE_SIZE,
      cursor,
      state: input.state
    });

    if (!result.ok) break;

    publications.push(...result.items);

    if (result.nextCursor === null) break;

    cursor = result.nextCursor;
    more = page === LOAD_PAGE_LIMIT - 1;
  }

  return { enabled: true, publications, more, canPublish, canSeeRules };
}

export type PublicationDetailData =
  | { enabled: false }
  | { enabled: true; found: false }
  | {
      enabled: true;
      found: true;
      publication: PublicationView;
      jobs: JobView[];
      labels: Map<string, AccountLabel>;
      me: string;
      canApprove: boolean;
      canCancel: boolean;
      canSchedule: boolean;
      canRetry: boolean;
    };

export async function loadPublicationDetail(input: {
  context: PublishingScreenContext;
  publicationId: string | null;
  readGuard: PublishingGuard;
  approveGuard: PublishingGuard;
  cancelGuard: PublishingGuard;
  scheduleGuard: PublishingGuard;
  retryGuard: PublishingGuard;
  can: PublishingCan;
}): Promise<PublicationDetailData> {
  const { context, can } = input;

  if (!isSocialPublishingEnabled()) return { enabled: false };

  if (input.publicationId === null) return { enabled: true, found: false };

  // An unknown id and another tenant's id are the same answer.
  const detail = await fetchPublication(
    context.tx,
    context.tenantId,
    input.publicationId
  );

  if (!detail) return { enabled: true, found: false };

  const visible = await loadVisibleAccounts(context, input.readGuard);

  return {
    enabled: true,
    found: true,
    publication: detail.publication,
    jobs: detail.jobs,
    labels: labelMap(visible.items),
    me: context.auth.context.tenantUserId,
    canApprove: await can(input.approveGuard),
    canCancel: await can(input.cancelGuard),
    canSchedule: await can(input.scheduleGuard),
    canRetry: await can(input.retryGuard)
  };
}

export type ComposeData =
  | { enabled: false }
  | {
      enabled: true;
      accounts: VisibleAccount[];
      moreAccounts: boolean;
      /** Providers with a publish adapter on this deployment. */
      providers: Set<string>;
      settings: SocialPublishingSettings;
    };

export async function loadCompose(input: {
  context: PublishingScreenContext;
  publishGuard: PublishingGuard;
}): Promise<ComposeData> {
  const { context } = input;

  if (!isSocialPublishingEnabled()) return { enabled: false };

  const visible = await loadVisibleAccounts(context, input.publishGuard);

  return {
    enabled: true,
    accounts: visible.items,
    moreAccounts: visible.more,
    providers: adapterProviders(),
    settings: await fetchSettings(context.tx, context.tenantId)
  };
}

export type RulesData =
  | { enabled: false }
  | {
      enabled: true;
      rules: PublishRuleView[];
      labels: Map<string, AccountLabel>;
      accounts: VisibleAccount[];
      settings: SocialPublishingSettings;
      canConfigureRules: boolean;
      canConfigureSettings: boolean;
    };

export async function loadRules(input: {
  context: PublishingScreenContext;
  readGuard: PublishingGuard;
  configureRulesGuard: PublishingGuard;
  configureSettingsGuard: PublishingGuard;
  can: PublishingCan;
}): Promise<RulesData> {
  const { context, can } = input;

  if (!isSocialPublishingEnabled()) return { enabled: false };

  const rules = await listRules(context.tx, context.tenantId);
  const visible = await loadVisibleAccounts(context, input.readGuard);

  return {
    enabled: true,
    rules,
    labels: labelMap(visible.items),
    accounts: visible.items,
    settings: await fetchSettings(context.tx, context.tenantId),
    canConfigureRules: await can(input.configureRulesGuard),
    canConfigureSettings: await can(input.configureSettingsGuard)
  };
}
