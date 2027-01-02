/**
 * Browser side of the channel-account WRITE forms (Issue #1154, ADR-0148 UP-08):
 * start a provider authorization, register a token or device account, set who may operate an account, and
 * record capability evidence with a review step.
 *
 * ## What it never does
 *
 * - It holds no credential: the registration endpoint takes none (the
 *   credential is written on the account's own page, through the existing
 *   write-only form), and the evidence reference is a REFERENCE (a review id, a
 *   contract number), never a secret.
 * - It touches no web storage and puts no field value in a URL. A success
 *   reloads the page with an allow-listed `?notice=` key, never echoed text.
 * - It trusts no id the server hands back for a redirect without checking that
 *   it is a UUID.
 *
 * Every mutation carries an `Idempotency-Key`; the key is reused for an
 * unchanged request, so a retry after a dropped response replays instead of
 * repeating. The endpoints are the authority: a message here only explains a
 * code the endpoint really emits.
 */
import {
  confirmButtonAction,
  holdForNavigation,
  messageBox,
  onAction,
  onSubmit,
  sendJson,
  sendJsonForData,
  lockElement
} from "./admin-form-client";
import { createIdempotencyKeySource } from "./admin-idempotency-key";
import { authorizationTarget } from "./channel-accounts-connect";
import { createStepUpField } from "./channel-accounts-step-up";
import { confirmationMatches } from "./channel-accounts-screen";

const ACCOUNTS_URL = "/api/v1/channel-accounts/accounts";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const keyFor = createIdempotencyKeySource();

function sayFrom(hostId: string): (key: string) => string {
  const host = document.getElementById(hostId);

  return (key) => host?.dataset[key] ?? "";
}

/** One error box, brought into view and focused when it shows (it is `role="alert"`). */
function errorBox(id: string) {
  const box = messageBox(id);

  return {
    clear: box.clear,
    show(message: string): void {
      box.show(message);
      const element = document.getElementById(id);

      element?.scrollIntoView({ block: "nearest" });
      element?.focus();
    }
  };
}

function value(id: string): string {
  const element = document.getElementById(id);

  return element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLTextAreaElement
    ? element.value
    : "";
}

function reloadWith(notice: string): void {
  holdForNavigation();
  window.location.assign(`${window.location.pathname}?notice=${notice}`);
}

/** The codes the three endpoints emit that are not specific to one form. */
function commonMessage(
  say: (key: string) => string,
  code: string | null
): string | null {
  switch (code) {
    case "RESOURCE_NOT_FOUND":
      return say("notFound");
    case "ACCESS_DENIED":
      return say("forbidden");
    case "IDEMPOTENCY_CONFLICT":
      return say("conflict");
    case "VALIDATION_ERROR":
      return say("invalid");
    default:
      return null;
  }
}

// ---- Connect a provider (list page) ----------------------------------------
const START_URL = "/api/v1/channel-accounts/connections/oauth/start";

export function mountConnect(): void {
  const say = sayFrom("channel-connect-i18n");
  const error = errorBox("channel-connect-error");

  function message(code: string | null): string {
    switch (code) {
      case "PROVIDER_ADAPTER_UNAVAILABLE":
      case "SECRET_STORE_UNAVAILABLE":
      case "CHANNEL_ACCOUNTS_DISABLED":
        return say("notConfigured");
      case "SCOPES_NOT_PERMITTED":
        return say("scopesRefused");
      case "TOO_MANY_PENDING":
        return say("tooMany");
      case "SCOPE_UNRESOLVED":
        return say("scopeRefused");
      default:
        return commonMessage(say, code) ?? say("failed");
    }
  }

  // The list the last refusal was about is marked and focused; the mark goes
  // with the next attempt.
  function markScope(id: string, invalid: boolean): void {
    const select = document.getElementById(id);

    if (!select) return;

    if (invalid) {
      select.setAttribute("aria-invalid", "true");
      select.setAttribute("aria-describedby", "channel-connect-error");
      select.focus();
    } else {
      select.removeAttribute("aria-invalid");
      select.removeAttribute("aria-describedby");
    }
  }

  onAction(".js-channel-connect", async (button) => {
    error.clear();

    const { provider, scopes, scopeSelectId } = button.dataset;

    if (!provider) return;
    if (scopeSelectId) markScope(scopeSelectId, false);

    const body: Record<string, unknown> = {
      provider,
      purpose: "publishing",
      scopes: (scopes ?? "").split(" ").filter(Boolean)
    };

    // Only a person limited to business scopes gets the list, and must choose.
    if (scopeSelectId) {
      const chosen = value(scopeSelectId);
      const at = chosen.indexOf(":");

      if (at < 0) {
        error.show(say("chooseScope"));
        markScope(scopeSelectId, true);
        return;
      }

      body.businessScope = {
        type: chosen.slice(0, at),
        id: chosen.slice(at + 1)
      };
    }

    const unlock = lockElement(button, say("busy"));
    const result = await sendJsonForData<{ authorizationUrl?: unknown }>(
      "POST",
      START_URL,
      body,
      { "Idempotency-Key": keyFor({ method: "POST", url: START_URL, body }) }
    );
    const target = result.ok
      ? authorizationTarget(result.data?.authorizationUrl)
      : null;

    if (target) {
      holdForNavigation();
      window.location.assign(target);
      return;
    }

    error.show(message(result.errorCode));
    unlock();
    if (scopeSelectId && result.errorCode === "SCOPE_UNRESOLVED") {
      markScope(scopeSelectId, true);
    }
  });
}

/**
 * The notice the callback's redirect produced: focused, so it is announced,
 * and `?connect=` taken off the address so a reload does not repeat it.
 */
export function announceConnectResult(): void {
  const notice = document.getElementById("channel-connect-result");

  if (!notice) return;

  notice.focus();

  const url = new URL(window.location.href);

  url.searchParams.delete("connect");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

// ---- Move an account to a new authorization (list page) --------------------
/**
 * "Use for <account>": `PUT accounts/{id}/connection`, confirmed first. When
 * the endpoint asks for a step-up, the code is asked for under the table and
 * the same button is pressed again. The box closes on every other outcome.
 */
export function mountUseConnection(
  /** Only a test answers without the dialog. */
  ask?: (message: string) => Promise<boolean>
): void {
  const say = sayFrom("channel-use-i18n");
  const error = errorBox("channel-use-error");

  function message(code: string | null): string {
    switch (code) {
      case "CONNECTION_NOT_FOUND":
      case "CONNECTION_NOT_ACTIVE":
      case "CONNECTION_MISMATCH":
      case "CONNECTION_PURPOSE_MISMATCH":
      case "AUTH_MODE_INVALID":
        return say("cannotUse");
      case "ACCOUNT_STATE_INVALID":
        return say("accountState");
      case "ACCOUNT_CONNECTION_CHANGED":
        return say("changed");
      case "ACCOUNT_ALREADY_REGISTERED":
        return say("alreadyRegistered");
      case "MFA_INVALID_CODE":
        return say("codeInvalid");
      case "MFA_LOCKED":
        return say("codeLocked");
      default:
        return commonMessage(say, code) ?? say("failed");
    }
  }

  // Which row the code box is asking for. A code, and the confirmation given
  // before it, belong to that account and authorization only.
  let pending: string | null = null;

  function closeStepUp(): void {
    pending = null;

    const box = document.getElementById("channel-use-stepup");
    const input = document.getElementById("channel-use-stepup-code");

    if (box) box.hidden = true;
    if (input instanceof HTMLInputElement) input.value = "";
  }

  onAction(".js-channel-use-connection", async (button) => {
    error.clear();

    const { accountId, connectionId } = button.dataset;

    if (
      !accountId ||
      !connectionId ||
      !UUID.test(accountId) ||
      !UUID.test(connectionId)
    ) {
      return;
    }

    const row = `${accountId}:${connectionId}`;
    const answering = pending === row;
    const prompt = button.dataset.stepUpPrompt ?? "";
    let code = "";

    if (answering) {
      code = value("channel-use-stepup-code").trim();

      if (code === "") {
        error.show(prompt);
        document.getElementById("channel-use-stepup-code")?.focus();
        return;
      }
    } else {
      closeStepUp();

      if (!(await confirmButtonAction(button, ask))) return;
    }

    const url = `${ACCOUNTS_URL}/${accountId}/connection`;
    const body = { connectionId };
    const unlock = lockElement(button, say("busy"));
    let result: { ok: boolean; errorCode: string | null } = {
      ok: true,
      errorCode: null
    };

    if (code !== "") {
      result = await sendJson("POST", "/api/v1/auth/mfa/step-up", { code });
    }

    if (result.ok) {
      result = await sendJson("PUT", url, body, {
        "Idempotency-Key": keyFor({ method: "PUT", url, body })
      });
    }

    if (result.ok) {
      closeStepUp();
      holdForNavigation();
      window.location.assign(
        `/admin/channel-accounts/${accountId}?notice=connection-set`
      );
      return;
    }

    closeStepUp();
    unlock();

    if (
      result.errorCode !== "STEP_UP_REQUIRED" &&
      result.errorCode !== "MFA_INVALID_CODE" &&
      result.errorCode !== "MFA_LOCKED"
    ) {
      error.show(message(result.errorCode));
      return;
    }

    pending = row;

    const box = document.getElementById("channel-use-stepup");
    const named = document.getElementById("channel-use-stepup-for");

    if (box) box.hidden = false;
    if (named) named.textContent = prompt;
    error.show(
      result.errorCode === "STEP_UP_REQUIRED"
        ? prompt
        : message(result.errorCode)
    );
    document.getElementById("channel-use-stepup-code")?.focus();
  });
}

// ---- Register an account (list page) ---------------------------------------
export function mountRegistration(): void {
  const say = sayFrom("channel-register-i18n");
  const error = errorBox("channel-register-error");
  const form = document.getElementById("channel-register-form");
  const combo = document.getElementById("channel-register-combo");

  const stepUp = createStepUpField("channel-register");

  function message(code: string | null): string {
    switch (code) {
      case "STEP_UP_REQUIRED":
        return say("stepUpPrompt");
      case "MFA_INVALID_CODE":
        return say("codeInvalid");
      case "MFA_LOCKED":
        return say("codeLocked");
      case "ACCOUNT_ALREADY_REGISTERED":
        return say("alreadyRegistered");
      case "EXTERNAL_ID_INVALID":
        return say("externalIdInvalid");
      case "PARENT_REQUIRED":
      case "PARENT_INVALID":
      case "PARENT_NOT_PUBLISH_AUTHORIZED":
        return say("parentRefused");
      case "CONNECTION_NOT_FOUND":
      case "CONNECTION_NOT_ACTIVE":
        return say("connectionRefused");
      case "SCOPE_UNRESOLVED":
        return say("scopeRefused");
      case "PROVIDER_UNKNOWN":
      case "PROVIDER_NOT_REGISTRABLE":
      case "ACCOUNT_KIND_INVALID":
      case "AUTH_MODE_INVALID":
      case "CONNECTION_MISMATCH":
      case "CONNECTION_REQUIRED":
        return say("shapeRefused");
      default:
        return commonMessage(say, code) ?? say("failed");
    }
  }

  // A child kind shows the parent list of its provider, an OAuth method the
  // authorisation list of its provider; every other list stays hidden and
  // DISABLED, so a hidden choice is neither validated nor sent. The field keys
  // are `parent:{provider}:{parentKind}` and `conn:{provider}` (the page builds
  // the same strings).
  function showRelated(): void {
    if (!(combo instanceof HTMLSelectElement)) return;

    const [provider, , authMode] = combo.value.split("|");
    const parentKind = combo.selectedOptions[0]?.dataset.parent;
    const wanted = [
      parentKind ? `parent:${provider}:${parentKind}` : "",
      authMode === "oauth2" ? `conn:${provider}` : ""
    ];

    form?.querySelectorAll<HTMLElement>("[data-for]").forEach((field) => {
      const on = wanted.includes(field.dataset.for ?? "");
      const select = field.querySelector("select");

      field.hidden = !on;

      if (select) {
        select.disabled = !on;
        select.required = on;
      }
    });
  }

  // An authorization that names its own subject supplies the identity: the
  // field is hidden, and nothing is sent.
  const identity = document.getElementById("channel-register-external-field");

  function syncIdentity(): void {
    if (!identity) return;

    const chosen = form?.querySelector<HTMLSelectElement>(
      'select[data-k="connectionId"]:not(:disabled)'
    );

    identity.hidden = chosen?.selectedOptions[0]?.dataset.subject === "true";
  }

  combo?.addEventListener("change", () => {
    showRelated();
    syncIdentity();
  });
  form
    ?.querySelectorAll('select[data-k="connectionId"]')
    .forEach((select) => select.addEventListener("change", syncIdentity));
  showRelated();
  syncIdentity();

  onSubmit("channel-register-form", async ({ submit }) => {
    error.clear();

    const [provider, accountKind, authMode] = value(
      "channel-register-combo"
    ).split("|");
    const fromConnection = identity?.hidden === true;
    const externalId = fromConnection
      ? ""
      : value("channel-register-external").trim();
    const displayName = value("channel-register-name").trim();

    if (!provider || !accountKind || !authMode) {
      error.show(say("chooseType"));
      return;
    }

    if ((!fromConnection && externalId === "") || displayName === "") {
      error.show(say("fieldsRequired"));
      return;
    }

    const body: Record<string, unknown> = {
      provider,
      accountKind,
      authMode,
      ...(fromConnection ? {} : { externalId }),
      displayName
    };
    let missing = false;

    // The related lists (parent, authorisation, business scope): each carries
    // the body field it fills in `data-k`; the scope is `type:id`.
    form
      ?.querySelectorAll<HTMLSelectElement>("select[data-k]:not(:disabled)")
      .forEach((select) => {
        const key = select.dataset.k ?? "";

        if (select.value === "") {
          missing ||= select.required;
        } else if (key === "businessScope") {
          const at = select.value.indexOf(":");

          body[key] = {
            type: select.value.slice(0, at),
            id: select.value.slice(at + 1)
          };
        } else {
          body[key] = select.value;
        }
      });

    if (missing) {
      error.show(say("chooseRelated"));
      return;
    }

    if (stepUp.missing()) {
      error.show(say("stepUpPrompt"));
      stepUp.focus();
      return;
    }

    const unlock = submit ? lockElement(submit, say("busy")) : () => {};
    let id: unknown;
    const result = await stepUp.run(async () => {
      const answer = await sendJsonForData<{ id?: unknown }>(
        "POST",
        ACCOUNTS_URL,
        body,
        {
          "Idempotency-Key": keyFor({
            method: "POST",
            url: ACCOUNTS_URL,
            body
          })
        }
      );

      id = answer.data?.id;

      return answer;
    });

    if (result.ok && typeof id === "string" && UUID.test(id)) {
      holdForNavigation();
      window.location.assign(
        `/admin/channel-accounts/${id}?notice=account-registered`
      );
      return;
    }

    if (result.ok) {
      // Registered, but the answer had no usable id: the list shows it.
      reloadWith("account-registered");
      return;
    }

    const asking = stepUp.asks(result.errorCode);

    error.show(message(result.errorCode));
    unlock();
    if (asking) stepUp.focus();
  });
}

// ---- Who may operate the account (detail page) -----------------------------
export function mountAssignments(): void {
  const say = sayFrom("channel-account-write-i18n");
  const assignError = errorBox("channel-account-error-assign");
  const modeError = errorBox("channel-account-error-mode");

  function message(code: string | null, fallback: string): string {
    switch (code) {
      case "LAST_OWNER":
        return say("lastOwner");
      case "OWNER_REQUIRED":
        return say("ownerRequired");
      case "USER_NOT_FOUND":
        return say("personNotFound");
      default:
        return commonMessage(say, code) ?? say(fallback);
    }
  }

  onSubmit("channel-account-assign-form", async ({ form, submit }) => {
    assignError.clear();

    const accountId = form.dataset.accountId;
    const tenantUserId = value("channel-account-assign-person");
    const kind = value("channel-account-assign-kind");

    if (!accountId || !UUID.test(accountId)) return;

    if (!UUID.test(tenantUserId)) {
      assignError.show(say("choosePerson"));
      return;
    }

    const url = `${ACCOUNTS_URL}/${accountId}/assignments`;
    const body = { tenantUserId, kind };
    const unlock = submit ? lockElement(submit, say("busy")) : () => {};
    const result = await sendJson("POST", url, body, {
      "Idempotency-Key": keyFor({ method: "POST", url, body })
    });

    if (result.ok) {
      reloadWith("person-assigned");
      return;
    }

    assignError.show(message(result.errorCode, "assignFailed"));
    unlock();
  });

  // Change one person's role (the endpoint is an upsert per person).
  onAction(".js-assignment-save", async (button) => {
    assignError.clear();

    const { accountId, personId, selectId } = button.dataset;
    const kind = selectId ? value(selectId) : "";

    if (!accountId || !personId || !UUID.test(accountId)) return;

    const url = `${ACCOUNTS_URL}/${accountId}/assignments`;
    const body = { tenantUserId: personId, kind };
    const unlock = lockElement(button, say("busy"));
    const result = await sendJson("POST", url, body, {
      "Idempotency-Key": keyFor({ method: "POST", url, body })
    });

    if (result.ok) {
      reloadWith("role-changed");
      return;
    }

    assignError.show(message(result.errorCode, "assignFailed"));
    unlock();
  });

  onAction(".js-assignment-remove", async (button) => {
    assignError.clear();

    const { accountId, assignmentId } = button.dataset;

    if (
      !accountId ||
      !assignmentId ||
      !UUID.test(accountId) ||
      !UUID.test(assignmentId)
    ) {
      return;
    }
    if (!(await confirmButtonAction(button))) return;

    const url = `${ACCOUNTS_URL}/${accountId}/assignments/${assignmentId}`;
    const unlock = lockElement(button, say("busy"));
    const result = await sendJson("DELETE", url, undefined, {
      "Idempotency-Key": keyFor({ method: "DELETE", url })
    });

    if (result.ok) {
      reloadWith("person-removed");
      return;
    }

    assignError.show(message(result.errorCode, "removeFailed"));
    unlock();
  });

  // Opening an account to the whole tenant is confirmed by TYPING its name.
  const modeSelect = document.getElementById("channel-account-access-mode");
  const confirmBox = document.getElementById(
    "channel-account-mode-confirm-box"
  );
  const modeForm = document.getElementById("channel-account-access-mode-form");

  function syncConfirm(): void {
    if (!(modeSelect instanceof HTMLSelectElement) || !confirmBox) return;

    confirmBox.hidden =
      modeSelect.value !== "tenant_wide" ||
      modeForm?.dataset.currentMode === "tenant_wide";
  }

  modeSelect?.addEventListener("change", syncConfirm);
  syncConfirm();

  onSubmit("channel-account-access-mode-form", async ({ form, submit }) => {
    modeError.clear();

    const accountId = form.dataset.accountId;
    const mode = value("channel-account-access-mode");

    if (!accountId || !UUID.test(accountId)) return;

    if (mode === form.dataset.currentMode) {
      modeError.show(say("modeUnchanged"));
      return;
    }

    if (
      mode === "tenant_wide" &&
      !confirmationMatches(
        value("channel-account-mode-confirm"),
        form.dataset.confirmText ?? ""
      )
    ) {
      modeError.show(say("mismatch"));
      document.getElementById("channel-account-mode-confirm")?.focus();
      return;
    }

    const url = `${ACCOUNTS_URL}/${accountId}/access-mode`;
    const body = { mode };
    const unlock = submit ? lockElement(submit, say("busy")) : () => {};
    const result = await sendJson("PUT", url, body, {
      "Idempotency-Key": keyFor({ method: "PUT", url, body })
    });

    if (result.ok) {
      reloadWith("access-mode-set");
      return;
    }

    modeError.show(message(result.errorCode, "modeFailed"));
    unlock();
  });
}

// ---- Capability evidence, with a review step (detail page) ------------------
export function mountCapabilityForm(): void {
  const say = sayFrom("channel-account-write-i18n");
  const error = errorBox("channel-account-error-capability");
  const form = document.getElementById("channel-account-capability-form");
  const fields = document.getElementById("channel-account-cap-fields");
  const review = document.getElementById("channel-account-cap-review");

  if (!(form instanceof HTMLFormElement) || !fields || !review) return;

  const select = document.getElementById("channel-account-cap-select");
  const state = document.getElementById("channel-account-cap-state");
  const kind = document.getElementById("channel-account-cap-kind");
  const evidenceBox = document.getElementById(
    "channel-account-cap-evidence-box"
  );
  const hint = document.getElementById("channel-account-cap-hint");

  function text(id: string, content: string): void {
    const element = document.getElementById(id);

    if (element) element.textContent = content;
  }

  function optionLabel(element: HTMLElement | null): string {
    return element instanceof HTMLSelectElement
      ? (element.selectedOptions[0]?.textContent ?? "").trim()
      : "";
  }

  /** A restricted cell accepts contract evidence only; a non-granting state needs none. */
  function sync(): void {
    if (
      !(select instanceof HTMLSelectElement) ||
      !(state instanceof HTMLSelectElement) ||
      !(kind instanceof HTMLSelectElement)
    ) {
      return;
    }

    const restricted = select.selectedOptions[0]?.dataset.restricted === "true";

    for (const option of Array.from(kind.options)) {
      option.disabled = restricted && option.dataset.contract !== "true";
    }

    if (kind.selectedOptions[0]?.disabled) {
      kind.value =
        Array.from(kind.options).find((option) => !option.disabled)?.value ??
        "";
    }

    if (evidenceBox) evidenceBox.hidden = state.value !== "granted";
    if (hint) hint.hidden = !restricted;
  }

  select?.addEventListener("change", sync);
  state?.addEventListener("change", sync);
  sync();

  // A row's "Record evidence" button picks its capability and moves to the form.
  onAction(".js-capability-pick", (button) => {
    if (select instanceof HTMLSelectElement && button.dataset.capability) {
      select.value = button.dataset.capability;
      sync();
      review?.setAttribute("hidden", "");
      fields?.removeAttribute("hidden");
      form.scrollIntoView({ block: "nearest" });
      select.focus();
    }
  });

  onSubmit("channel-account-capability-form", () => {
    // Step one: validate and SHOW what will be recorded. Nothing is sent yet.
    error.clear();

    const capability = value("channel-account-cap-select");
    const chosen = value("channel-account-cap-state");
    const evidenceKind = value("channel-account-cap-kind");
    const evidenceRef = value("channel-account-cap-ref").trim();

    if (capability === "") {
      error.show(say("chooseCapability"));
      return;
    }

    if (chosen === "granted" && (evidenceKind === "" || evidenceRef === "")) {
      error.show(say("evidenceRequired"));
      document.getElementById("channel-account-cap-ref")?.focus();
      return;
    }

    text("channel-account-cap-review-capability", optionLabel(select));
    text("channel-account-cap-review-state", optionLabel(state));
    text(
      "channel-account-cap-review-evidence",
      chosen === "granted"
        ? `${optionLabel(kind)}: ${evidenceRef}`
        : say("noEvidence")
    );
    fields.hidden = true;
    review.hidden = false;
    document.getElementById("channel-account-cap-confirm")?.focus();
  });

  onAction("#channel-account-cap-back", () => {
    error.clear();
    review.hidden = true;
    fields.hidden = false;
    document.getElementById("channel-account-cap-select")?.focus();
  });

  onAction("#channel-account-cap-confirm", async (button) => {
    error.clear();

    const accountId = form.dataset.accountId;
    const capability = value("channel-account-cap-select");
    const chosen = value("channel-account-cap-state");

    if (!accountId || !UUID.test(accountId) || capability === "") return;

    const granted = chosen === "granted";
    const body = {
      state: chosen,
      evidenceKind: granted ? value("channel-account-cap-kind") : null,
      evidenceRef: granted ? value("channel-account-cap-ref").trim() : null
    };
    const url = `${ACCOUNTS_URL}/${accountId}/capabilities/${capability}`;
    const unlock = lockElement(button, say("busy"));
    const result = await sendJson("PUT", url, body, {
      "Idempotency-Key": keyFor({ method: "PUT", url, body })
    });

    if (result.ok) {
      reloadWith("capability-recorded");
      return;
    }

    // Back to the form with what was typed: the refusal says what to change.
    review.hidden = true;
    fields.hidden = false;

    switch (result.errorCode) {
      case "PROVIDER_UNKNOWN":
      case "PROVIDER_BARRED":
      case "PROVIDER_UNVERIFIED":
      case "PROVIDER_NOT_OFFERED":
      case "PROVIDER_RESTRICTED":
      case "ACCOUNT_KIND_CONTAINER":
        error.show(say("capabilityRefused"));
        break;
      case "SCOPE_NOT_GRANTED":
        error.show(say("scopeNotGranted"));
        break;
      case "ACCOUNT_STATE_INVALID":
        error.show(say("accountState"));
        break;
      default:
        error.show(
          commonMessage(say, result.errorCode) ?? say("capabilityFailed")
        );
    }

    unlock();
  });
}
