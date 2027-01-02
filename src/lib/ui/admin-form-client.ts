/**
 * Tiny client-side helpers shared by the admin/login page `<script>`s
 * (Issue #166, ported from awcms-mini's `admin-form-client.ts`).
 *
 * Its existence as an IMPORTED module is load-bearing for CSP, not just DRY:
 * Astro inlines a hoisted `<script>` that has no imports (emitting
 * `<script type="module">…code…</script>`), but bundles one that DOES import
 * into an EXTERNAL `/_astro/*.js` file. This app's middleware CSP is
 * `default-src 'self'` with no `'unsafe-inline'` (see astro.config.mjs /
 * security-headers.ts), so an inline script is BLOCKED and the page's
 * behaviour silently dies. Importing `lockElement` from here forces every
 * page script that uses it external, where `'self'` allows it. Verified
 * empirically: without the import the login script inlined; with it, it emits
 * an external module.
 *
 * ## Why the lifecycle helpers below exist (Issue #552)
 *
 * Measured on 2026-08-13, per-page script chunks were 98,379 B of a 180,000 B
 * client budget — 56% of everything the browser downloads, across 43 files
 * that shared 1,039 B between them. Nearly every admin mutation was writing
 * the same nine statements by hand: read a message box, guard a
 * double-click, lock the button, clear the box, send, reload on success,
 * otherwise map an error code to a sentence and unlock. Ninety-two reload
 * sites and 106 `lockElement` sites is not a DRY complaint — it is the same
 * bytes shipped ninety-two times, and ninety-two places the behaviour on
 * failure can quietly drift apart.
 *
 * So the helpers here own the LIFECYCLE and leave the page the two things that
 * are genuinely its own: what to send, and what to say when it fails.
 *
 * They are positional rather than an options object on purpose. An options
 * object costs its property names at every call site — about 30 B minified,
 * ninety-two times — which is a meaningful slice of the saving this exists to
 * produce.
 *
 * ## Single flight is the DEFAULT here (Issue #1224)
 *
 * Until #1224 the only protection against a double submit was a page script
 * remembering to call {@link lockElement} on its own button — `onSubmit`,
 * `onSubmitAll` and `onAction` kept no state at all, so a page that forgot
 * (or a future page) shipped a form that created two records on a fast double
 * tap. The three binders now own an in-flight flag per form (per button for
 * `onAction`): while the handler's promise is pending, a further `submit` or
 * `click` is IGNORED — not queued — and the flag is released in `finally`, so a
 * throw, an `{ ok: false }` and a network error all leave the form usable.
 *
 * The state machine is {@link createSingleFlight}: pure, no DOM, driven through
 * three injected ports so `tests/admin-single-flight.test.ts` can exercise it
 * without a browser. The DOM adapter below it is thin.
 *
 * - **Visible state.** While pending the form gets `aria-busy="true"` and its
 *   submit button is disabled, WITHOUT touching its label. A page that already
 *   calls `lockElement(submit, "Saving…")` keeps its own busy label: every
 *   disable goes through ONE registry (`controlLocks`), so the second
 *   `lockElement` on an already-locked control never captures the busy label as
 *   the "original", and releasing restores exactly what was there before.
 * - **Implicit submission.** The flag, not the disabled button, is the guard:
 *   a disabled default button does not stop every browser's Enter-key submit,
 *   and `preventDefault()` runs for the ignored event too, so it never falls
 *   through to a native POST.
 * - **Success that navigates keeps the lock.** A page that reloads/redirects
 *   on success calls {@link holdForNavigation} (`mutateAndReload` already does),
 *   or simply leaves its own `lockElement` un-released as it always did; either
 *   way the form stays locked until the navigation. A `pageshow` with
 *   `persisted` (the bfcache back button restores the DOM exactly as it was
 *   left, locked) releases every held lock again.
 * - **Server side stays authoritative.** None of this replaces an
 *   `Idempotency-Key` or a unique constraint; it removes the duplicate request
 *   before it exists. The audit of every entry point is
 *   `docs/awcms/ui-single-flight-audit.md`, and
 *   `tests/single-flight-source-contract.test.ts` fails when a page script
 *   binds `submit` or a mutating `click` outside these helpers.
 */
import { LOCALE_INTL_TAG, type Locale } from "../i18n/locales";
import { confirmAction } from "./confirm-dialog-client";

/**
 * The ONE place a control is disabled for a request. Keyed by the control so
 * that `lockElement` (a page's own busy label) and the in-flight guard (below)
 * share a single record instead of each remembering "the original".
 *
 * `label` is `undefined` until a caller swaps it: the guard disables a button
 * without rewriting its text (and `textContent =` would flatten any icon the
 * button holds), so only a `lockElement` captures and restores a label.
 * `page` marks a lock some page took itself — and, if it is still held when
 * the handler settles, the page meant it to outlive the handler (it is
 * navigating).
 *
 * `focused` marks a control that had focus when it was locked. A disabled
 * control cannot hold focus, so neither the browser nor a closing `<dialog>`
 * can give it back; {@link release} does, unless the page moved focus on.
 */
type ControlLock = {
  disabled: boolean;
  focused: boolean;
  label?: string | null;
  page: boolean;
};

const controlLocks = new Map<HTMLButtonElement, ControlLock>();

function acquire(element: HTMLButtonElement): ControlLock {
  let lock = controlLocks.get(element);

  if (!lock) {
    lock = {
      disabled: element.disabled,
      focused: element.ownerDocument?.activeElement === element,
      page: false
    };
    controlLocks.set(element, lock);
    element.disabled = true;
    armPageShow();
  }

  return lock;
}

/**
 * Where a button keeps its words. An icon row action (ADR-0211) holds a glyph
 * beside them, and writing `textContent` on the button itself would remove it.
 */
function labelOf(element: HTMLButtonElement): Element {
  return element.querySelector?.("[data-row-label]") ?? element;
}

function release(element: HTMLButtonElement, lock?: ControlLock): void {
  const held = controlLocks.get(element);

  // `lock` identifies the caller's own acquisition: a stale `unlock()` from an
  // earlier request must not release a later, unrelated one.
  if (!held || (lock && held !== lock)) return;

  controlLocks.delete(element);
  // Only undo OUR disable: if the page changed `disabled` during the flight
  // (dirty tracking, a save bar), its value stands.
  if (element.disabled) element.disabled = held.disabled;
  if (held.label !== undefined) {
    const words = labelOf(element);
    words.textContent = held.label;
    if (words !== element) element.removeAttribute("aria-busy");
  }
  if (!held.focused) return;

  // Lost: nothing has focus, or a button of a dialog that is closed by now.
  const { activeElement, body } = element.ownerDocument;
  if (
    !activeElement ||
    activeElement === body ||
    // Optional call: older browsers lack it, and a release must never throw.
    activeElement.checkVisibility?.() === false
  ) {
    element.focus({ preventScroll: true });
  }
}

/**
 * Disables a button and swaps its label to a busy string for the duration of
 * an async action, returning an `unlock()` that restores both.
 *
 * Idempotent (#1224): locking a control the in-flight guard has ALREADY
 * disabled only swaps its label, and the first of the two releases restores
 * the original disabled state and label — never the busy one.
 */
export function lockElement(
  element: HTMLButtonElement,
  busyLabel: string
): () => void {
  // Idempotent: on a control the in-flight guard (or an earlier call) already
  // locked, this only swaps the label — it never records the BUSY label as the
  // original.
  const lock = acquire(element);

  const words = labelOf(element);
  if (lock.label === undefined) lock.label = words.textContent;
  lock.page = true;
  words.textContent = busyLabel;
  // The words of an icon button are hidden from sight, so it also shows that it
  // is busy.
  if (words !== element) element.setAttribute("aria-busy", "true");

  return () => release(element, lock);
}

/** The methods every admin mutation helper here accepts. */
export type JsonMutationMethod = "POST" | "PATCH" | "PUT" | "DELETE";

/** The response envelope every endpoint in this app answers with. */
type JsonEnvelope = {
  success?: boolean;
  data?: unknown;
  error?: { code?: string; details?: unknown };
};

/**
 * What {@link sendJsonRequest} answers: the narrow verdict every caller wants,
 * plus the raw envelope for the two that want more.
 */
export type JsonRequestResult = {
  ok: boolean;
  errorCode: string | null;
  payload: JsonEnvelope | null;
};

/**
 * The ONE same-origin JSON mutation in this codebase (finding D12).
 *
 * There used to be three near-identical copies of this fetch — `sendJson`,
 * `sendJsonForData` here, and `sendJsonWithFieldErrors` in
 * `admin-field-errors-client.ts` — and they had already drifted: two supported
 * `extraHeaders`, bodyless requests and `DELETE`; the third supported none of
 * it, so `/admin/seo` reported "invalid" without saying which field for no
 * reason anybody chose. Three copies of a fetch is also three copies of the
 * bytes, on a client budget that is measured.
 *
 * The three survive as PROJECTIONS of this one. They are not merged into a
 * single public function, because their differing return shapes are a real
 * control: `sendJson`'s narrow `{ ok, errorCode }` is what stops thirty-odd
 * call sites from painting internal detail onto the page (Issue #540), and
 * widening it for everyone to serve two callers would remove that property
 * from all of them.
 *
 * Uses COOKIE auth: the session + tenant cookies ride along automatically
 * (`credentials: "same-origin"`), and `resolveAuthInputs` reads the tenant from
 * the `awcms_tenant_id` cookie — so an admin-page form needs no manual
 * `X-AWCMS-Tenant-ID` header.
 *
 * `body` is optional so a bodyless mutation (e.g. `DELETE /roles/{id}`, a
 * restore/toggle) can be sent without an empty-object payload; when omitted no
 * request body and no `Content-Type` header are attached.
 *
 * `extraHeaders` is merged UNDER the `Content-Type` a JSON body sets, never
 * over it — used by high-risk mutations that must carry an `Idempotency-Key`.
 * (The field-errors copy merged them the other way round, so a caller could
 * have overridden `Content-Type`; nothing did, and this order is the one both
 * docblocks claimed.)
 *
 * Never throws.
 */
export async function sendJsonRequest(
  method: JsonMutationMethod,
  url: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<JsonRequestResult> {
  return sendEnvelopeRequest(
    method,
    url,
    body === undefined ? undefined : JSON.stringify(body),
    "application/json",
    extraHeaders
  );
}

/** The text bodies {@link sendTextRequest} may carry. */
export type TextBodyContentType = "text/csv" | "text/plain";

/**
 * The text sibling of {@link sendJsonRequest} (Issue #1746): a same-origin
 * mutation whose REQUEST body is text (a CSV import) rather than JSON, while the
 * RESPONSE is still the admin API's JSON envelope.
 *
 * It lives here, and goes through the same {@link sendEnvelopeRequest} core,
 * so the success-envelope check (`response.ok && payload?.success === true`) is
 * written exactly once — `tests/admin-json-client-core.test.ts` fails when a
 * second copy appears beside a hand-built mutation.
 *
 * `text` is sent AS IS: no trimming, no re-encoding, no JSON quoting. The
 * `Content-Type` is the one given (default `text/csv`) and, as for JSON,
 * `extraHeaders` (e.g. `Idempotency-Key`) are merged UNDER it, never over it.
 * Cookie credentials, CSRF posture and failure handling are identical to
 * {@link sendJsonRequest}. Never throws.
 */
export async function sendTextRequest(
  method: JsonMutationMethod,
  url: string,
  text: string,
  extraHeaders?: Record<string, string>,
  contentType: TextBodyContentType = "text/csv"
): Promise<JsonRequestResult> {
  return sendEnvelopeRequest(method, url, text, contentType, extraHeaders);
}

/**
 * The ONE fetch + envelope check behind {@link sendJsonRequest} and
 * {@link sendTextRequest}. `body` is already serialised; when it is `undefined`
 * no request body and no `Content-Type` header are attached.
 */
async function sendEnvelopeRequest(
  method: JsonMutationMethod,
  url: string,
  body: string | undefined,
  contentType: string,
  extraHeaders?: Record<string, string>
): Promise<JsonRequestResult> {
  try {
    const headers: Record<string, string> = { ...extraHeaders };

    if (body !== undefined) {
      headers["Content-Type"] = contentType;
    }

    const response = await fetch(url, {
      method,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      credentials: "same-origin",
      body
    });
    const payload = (await response
      .json()
      .catch(() => null)) as JsonEnvelope | null;

    if (response.ok && payload?.success === true) {
      return { ok: true, errorCode: null, payload };
    }

    return { ok: false, errorCode: payload?.error?.code ?? null, payload };
  } catch {
    return { ok: false, errorCode: "NETWORK_ERROR", payload: null };
  }
}

/**
 * Sends a JSON body and returns ONLY `{ ok, errorCode }` — the shape callers
 * show a generic message from, so no screen can surface internal detail by
 * accident (Issue #540). What most admin buttons want.
 */
export async function sendJson(
  method: JsonMutationMethod,
  url: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<{ ok: boolean; errorCode: string | null }> {
  const { ok, errorCode } = await sendJsonRequest(
    method,
    url,
    body,
    extraHeaders
  );

  return { ok, errorCode };
}

/**
 * As {@link sendJson}, but ALSO returns the response `data` — for the one class
 * of endpoint whose whole point is what it hands back.
 *
 * ## Why this is separate, and should stay rare
 *
 * `sendJson`'s narrow shape is deliberate: widening it for everyone would
 * remove that property from 30-odd call sites to serve two.
 *
 * The exception exists for responses like the delegated-access approval, which
 * returns a single-use code that appears EXACTLY ONCE and cannot be re-read.
 * Discarding it would mean the operator has to revoke the grant and approve a
 * new one — a worse outcome than the narrow shape protects against.
 *
 * The error half stays narrow: on failure this returns `data: null` and the
 * same `errorCode`, so a failed call still cannot leak anything.
 */
export async function sendJsonForData<TData>(
  method: JsonMutationMethod,
  url: string,
  body?: unknown,
  extraHeaders?: Record<string, string>
): Promise<{ ok: boolean; errorCode: string | null; data: TData | null }> {
  const result = await sendJsonRequest(method, url, body, extraHeaders);

  return {
    ok: result.ok,
    errorCode: result.errorCode,
    data: result.ok
      ? ((result.payload?.data as TData | undefined) ?? null)
      : null
  };
}

/** What {@link sendJson} answers — the half {@link mutateAndReload} reads. */
export type MutationOutcome = { ok: boolean; errorCode: string | null };

/**
 * A message region on an admin page: hidden until something goes wrong.
 *
 * Every screen had its own three-line `showError` closing over its own
 * `getElementById`. The element is looked up ONCE here, at module evaluation,
 * which is also when the page's own copies did it.
 *
 * `show` tolerates a missing element rather than throwing, because the boxes
 * are frequently inside a permission-gated branch: a viewer without the write
 * permission gets a page where the box was never rendered, and a mutation they
 * cannot trigger is not a reason for a TypeError in the console.
 */
export type MessageBox = {
  show(message: string): void;
  clear(): void;
};

export function messageBox(id: string): MessageBox {
  const element = document.getElementById(id);

  return {
    show(message: string): void {
      if (!element) return;
      element.textContent = message;
      element.hidden = false;
    },
    clear(): void {
      if (element) element.hidden = true;
    }
  };
}

const FLASH_STORAGE_KEY = "awcms.admin.flash";
const FLASH_KEY_PATTERN = /^[a-z0-9-]{1,40}$/;
/** A flash older than this is a reload that went elsewhere; it is dropped. */
const FLASH_MAX_AGE_MS = 10_000;

/**
 * Remembers WHICH of the page's own messages to show, then reloads — so a
 * successful mutation that reloads the page is no longer silent.
 *
 * ## What is stored, and what is deliberately not
 *
 * `sessionStorage` holds a short CATALOG KEY (`^[a-z0-9-]{1,40}$`) with the
 * page path and a timestamp (so it neither crosses screens nor outlives ~10 s), never the
 * message text and never data from the response. The text itself is rendered
 * server-side, already translated, into `data-flash-<key>` attributes on the
 * status element, so {@link showFlash} can only ever show a sentence the page
 * itself shipped: a key nothing declared shows nothing, and no free text from
 * storage reaches the DOM. Nothing sensitive may be passed here — an invitation
 * address, a token or a secret does not belong in this call, and a screen that
 * handles secrets (the channel-account manager) does not use it at all and
 * keeps its stateless `?notice=` allow-list instead.
 *
 * Storage can throw (blocked site data): the reload still happens and the
 * message is simply lost, the silence this replaces — never a broken page.
 */
export function flashAndReload(key: string): void {
  try {
    if (FLASH_KEY_PATTERN.test(key)) {
      // Scoped to the page and the moment: a reload that lands elsewhere
      // (step-up, login) must not surface this sentence on a later visit, nor
      // on another screen that happens to share the key.
      sessionStorage.setItem(
        FLASH_STORAGE_KEY,
        JSON.stringify({
          key,
          path: window.location.pathname,
          at: Date.now()
        })
      );
    }
  } catch {
    /* blocked storage: reload without the message */
  }

  holdForNavigation();
  window.location.reload();
}

/**
 * The catalog key inside a stored flash, or `null` when the record is
 * malformed, belongs to another path, or is older than the allowed age.
 */
function parseFlash(raw: string): string | null {
  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (typeof value !== "object" || value === null) return null;

  const { key, path, at } = value as Record<string, unknown>;

  if (typeof key !== "string" || !FLASH_KEY_PATTERN.test(key)) return null;
  if (typeof path !== "string" || path !== window.location.pathname) {
    return null;
  }
  if (typeof at !== "number") return null;

  const age = Date.now() - at;

  return age >= 0 && age <= FLASH_MAX_AGE_MS ? key : null;
}

/**
 * Shows, and forgets, the message {@link flashAndReload} left behind, in the
 * status element `id`. The stored key is removed as soon as it is read,
 * whether or not it matched, so a message appears once and a stale key cannot
 * resurface on a later page. Scrolls the element into view because the reload
 * restores scroll position and a notice above a long table would otherwise
 * appear where nobody is looking.
 */
export function showFlash(id: string): void {
  try {
    const raw = sessionStorage.getItem(FLASH_STORAGE_KEY);

    if (raw === null) return;
    sessionStorage.removeItem(FLASH_STORAGE_KEY);

    const key = parseFlash(raw);

    if (key === null) return;

    const element = document.getElementById(id);
    const message =
      element && FLASH_KEY_PATTERN.test(key)
        ? element.getAttribute(`data-flash-${key}`)
        : null;

    if (!element || !message) return;

    element.textContent = message;
    element.hidden = false;
    element.scrollIntoView({ block: "nearest" });
  } catch {
    /* blocked storage: nothing was remembered */
  }
}

/**
 * Reads a text field out of a `FormData` the way every admin form wants it:
 * a string, never `null`, never a `File`, trimmed.
 *
 * `String(data.get(name) ?? "").trim()` appeared 112 times across the pages.
 */
export function field(data: FormData, name: string): string {
  return String(data.get(name) ?? "").trim();
}

/**
 * Trimmed value of an input / select / textarea by element ID — for the panels
 * that are a group of controls rather than a `<form>`, so there is no
 * `FormData` to read.
 *
 * Absent element → `""`, deliberately. These controls sit inside
 * permission-gated branches, so "not rendered" is a normal state and a throw
 * here would take out the whole handler.
 */
export function inputValue(id: string): string {
  const element = document.getElementById(id) as
    HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
  return element ? element.value.trim() : "";
}

/** Blank text → `null`, which these APIs read as "unset this field". */
export function blankToNull(value: string): string | null {
  return value === "" ? null : value;
}

/**
 * Fills every `datetime-local` control that holds a stored time, in the
 * reader's own timezone. Only the browser knows that timezone, so the page puts
 * the stored time in `data-instant` and leaves `value` out: two forms once
 * filled the control on the server, in UTC, and every save moved the schedule
 * by the reader's offset (Issue #2278).
 */
export function showStoredDateTimes(): void {
  for (const control of document.querySelectorAll<HTMLInputElement>(
    "input[data-instant]"
  )) {
    const time = new Date(control.dataset.instant!);
    const offset = time.getTimezoneOffset() * 60_000;

    control.defaultValue = new Date(time.getTime() - offset)
      .toISOString()
      .slice(0, 16);
  }
}

/**
 * A `datetime-local` control's value as an ABSOLUTE instant, or `null` when it
 * is blank or unparseable.
 *
 * This is not a convenience. `datetime-local` yields `2026-08-21T09:00` with no
 * zone, and every endpoint in this repo that accepts a schedule hands the string
 * to `new Date(...)` on the SERVER — which reads it in the server's timezone,
 * not the operator's. A campaign scheduled from Palangka Raya would start at the
 * wrong hour and nothing would report an error, because both sides parsed
 * successfully.
 *
 * Converting in the browser is the only place the operator's own offset is
 * known, so every screen with a schedule field must go through here.
 */
export function localDateTimeToInstant(id: string): string | null {
  const control = document.getElementById(id) as HTMLInputElement | null;

  if (!control) return null;

  // Nobody touched it, so the stored time stays exactly as it is. The control
  // shows whole minutes, and in the hour that a clock change repeats it cannot
  // tell which of the two is meant.
  if (control.value === control.defaultValue) {
    return control.dataset.instant ?? null;
  }

  const parsed = new Date(control.value);

  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * A stored time for a text that a page script writes, in the words that
 * `AdminTime.astro` uses with `seconds`: "23 Dec 2026, 03:41:44 UTC".
 *
 * It does not call `formatUtcDateTime()`, which would bring its options and its
 * cache into every admin page for this one line. `tests/admin-time.test.ts`
 * holds the two to the same words.
 */
export function utcDateTime(value: string): string {
  const language = document.documentElement.lang as Locale;

  return new Date(value).toLocaleString(LOCALE_INTL_TAG[language], {
    dateStyle: "medium",
    timeStyle: "long",
    timeZone: "UTC"
  });
}

/**
 * A checkbox's state by element ID.
 *
 * Read from the ELEMENT, never from `FormData`: an unchecked checkbox is absent
 * from `FormData` entirely, so `field(data, "isActive")` cannot tell "unchecked"
 * apart from "the control was never rendered" — and those two must produce
 * different requests on a permission-gated screen.
 */
export function checkboxChecked(id: string, fallback = false): boolean {
  const element = document.getElementById(id);

  return element instanceof HTMLInputElement ? element.checked : fallback;
}

/** An integer control by element ID, falling back when blank or not a number. */
export function integerValue(id: string, fallback: number): number {
  const parsed = Number(inputValue(id));

  return Number.isInteger(parsed) ? parsed : fallback;
}

/**
 * What the in-flight state machine needs from its host. Three ports, no DOM:
 * the browser adapter below implements them with `aria-busy` and the control
 * registry, and the unit test with a recorder.
 */
export type FlightPorts<K> = {
  /** Show the busy state on `key` (a flight has started). */
  enter(key: K): void;
  /** Undo `enter` (the flight ended, or its held lock is being released). */
  leave(key: K): void;
  /** Asked once the task has settled: keep the lock because the page is leaving? */
  holds(key: K): boolean;
};

/**
 * Single-flight per key: while a task for `key` is pending, a second `run` for
 * the same key is IGNORED (resolves `false`, runs nothing, queues nothing).
 * Different keys are independent — two rows of one table may act at once.
 *
 * The flag is released in `finally`, so a throw and a failed outcome both free
 * the key. The one exception is `holds`: a task that RETURNS having started a
 * navigation keeps its key until {@link createSingleFlight}'s `release()` (the bfcache restore).
 */
export function createSingleFlight<K>(ports: FlightPorts<K>) {
  const active = new Set<K>();
  const held = new Set<K>();

  return {
    async run(key: K, task: () => unknown): Promise<boolean> {
      if (active.has(key)) return false;

      active.add(key);
      ports.enter(key);

      let keep = false;

      try {
        await task();
        // Hold only after a NORMAL return: a throw always frees the key.
        keep = ports.holds(key);
      } finally {
        if (keep) held.add(key);
        else {
          active.delete(key);
          ports.leave(key);
        }
      }

      return true;
    },
    /** Frees every key kept by `holds` (the page came back from the bfcache). */
    release(): void {
      for (const key of held) {
        held.delete(key);
        active.delete(key);
        ports.leave(key);
      }
    }
  };
}

let navigating = false;
let navTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Says the handler is about to leave the page (reload, redirect), so its form
 * must stay locked until the navigation instead of being re-armed on a page
 * that is already going away. `mutateAndReload` calls it; a page that does its
 * own `location.reload()/assign()` after a request calls it too.
 */
export function holdForNavigation(): void {
  navigating = true;
  armPageShow();
  // A navigation that never replaces this page (download, cancelled unload)
  // must not leave the form locked: if the page is still alive after 10 s, the
  // hold is released. A page that really left never runs this.
  clearTimeout(navTimer);
  navTimer = setTimeout(() => restoreOnPageShow({ persisted: true }), 1e4);
}

/**
 * The window the `pageshow` listener was added to. Keyed by the object rather
 * than a boolean: a browser has one window so this arms once, while a test
 * process that swaps `globalThis.window` between files gets the listener on the
 * window it is actually using, instead of whichever file happened to run first.
 */
let pageShowWindow: unknown = null;

/**
 * The bfcache back button restores the DOM exactly as it was when the user left
 * it — locked, with a busy label — and no script re-runs. This is the only way
 * back to a usable form.
 */
export function restoreOnPageShow(event: { persisted?: boolean }): void {
  if (!event.persisted) return;

  navigating = false;
  singleFlight.release();
  for (const element of [...controlLocks.keys()]) release(element);
}

function armPageShow(): void {
  if (typeof window === "undefined" || pageShowWindow === window) return;

  pageShowWindow = window;
  window.addEventListener("pageshow", restoreOnPageShow);
}

/** The submit control of a form: a descendant, or `form="<id>"` outside it. */
function submitOf(form: HTMLFormElement): HTMLButtonElement | null {
  // A form's submit button is USUALLY a descendant, but `SettingsSaveBar`
  // (Issue #854 part 2) renders it outside the `<form>` and links it back
  // with `form="<id>"` — the standard HTML mechanism for a submit control
  // that is not nested inside the form it submits. Falling back to that
  // lookup keeps the busy-label/disable behaviour working for a form adopting
  // the bar, without requiring every OTHER form on this screen to also have
  // an id (the fallback only runs when the first query finds nothing).
  return (
    form.querySelector<HTMLButtonElement>('button[type="submit"]') ??
    (form.id
      ? document.querySelector<HTMLButtonElement>(
          `button[type="submit"][form="${form.id}"]`
        )
      : null)
  );
}

/** The control a flight disables: the form's submit button, or the button itself. */
function controlOf(host: HTMLElement): HTMLButtonElement | null {
  return host instanceof HTMLFormElement
    ? submitOf(host)
    : (host as HTMLButtonElement);
}

const singleFlight = /* @__PURE__ */ createSingleFlight<HTMLElement>({
  enter(host) {
    host.setAttribute("aria-busy", "true");
    const control = controlOf(host);
    if (control) acquire(control);
  },
  leave(host) {
    host.removeAttribute("aria-busy");
    const control = controlOf(host);
    if (control) release(control);
  },
  holds(host) {
    const control = controlOf(host);
    // The navigation hold is ONE-SHOT: it belongs to the flight that settles
    // next, so a concurrent flight on another control is not held by it.
    const nav = navigating;

    navigating = false;

    return nav || (!!control && controlLocks.get(control)?.page === true);
  }
});

/** What {@link onSubmit} hands its handler. */
export type SubmitContext = {
  form: HTMLFormElement;
  data: FormData;
  /**
   * The form's `type="submit"` button, for {@link mutateAndReload} to lock.
   *
   * `null` when the markup has none. That is not treated as a reason to abort:
   * a submit event cannot fire without a submit control, so a null here means
   * the markup changed shape, and refusing to send would turn a cosmetic
   * regression into a dead form with no message.
   */
  submit: HTMLButtonElement | null;
};

function submitContext(form: HTMLFormElement): SubmitContext {
  return { form, data: new FormData(form), submit: submitOf(form) };
}

/**
 * Binds a submit handler to the form with `formId`, with `preventDefault`
 * already called and the `FormData` already read.
 *
 * Single flight (#1224): a second `submit` while the handler's promise is
 * pending is ignored (the native POST is still suppressed), and the form shows
 * `aria-busy` with its submit button disabled until the handler settles.
 *
 * Binding is unconditional and silently does nothing when the form is absent —
 * which is the normal case, not an error: admin forms render only inside a
 * `canCreate`-style branch, while Astro hoists every `<script>` at build time
 * and ships it to every viewer of the page.
 */
export function onSubmit(
  formId: string,
  handler: (context: SubmitContext) => void | Promise<void>
): void {
  const form = document.getElementById(formId);
  if (!(form instanceof HTMLFormElement)) return;

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void singleFlight.run(form, () => handler(submitContext(form)));
  });
}

/**
 * Asks the operator to confirm a destructive row action (Issue #1796). Call it
 * first in the `onAction` handler of every button that revokes, rejects,
 * removes or signs someone out: `if (!(await confirmButtonAction(button))) return;`
 *
 * The question is the button's own server-rendered, translated `data-confirm`
 * text. With no text there is nothing translated to ask, so this answers
 * `false`: the action is not taken. That is the fail-closed direction, the same
 * one `confirmAction()` itself takes when its dialog is missing. A page that
 * forgets the attribute therefore loses the action (a test catches it) rather
 * than silently gaining an unconfirmed destructive click.
 *
 * `ask` is a parameter only so a test can answer without a DOM. This is a
 * client-side courtesy, not an authorisation: the endpoint still decides.
 */
export async function confirmButtonAction(
  button: { dataset: DOMStringMap },
  ask: (message: string) => Promise<boolean> = confirmAction
): Promise<boolean> {
  const message = button.dataset.confirm;
  if (!message) return false;
  return ask(message);
}

/**
 * As {@link onSubmit}, but for the pages that render one form PER ROW —
 * a grant form per role, a reply form per comment — where there is no single
 * id to bind to and binding per row would be one listener per row.
 */
export function onSubmitAll(
  selector: string,
  handler: (context: SubmitContext) => void | Promise<void>
): void {
  document.addEventListener("submit", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const form = target.closest(selector);
    if (!(form instanceof HTMLFormElement)) return;

    event.preventDefault();
    void singleFlight.run(form, () => handler(submitContext(form)));
  });
}

/**
 * Binds ONE delegated click listener for every button matching `selector`.
 *
 * Delegation rather than `querySelectorAll(...).forEach(addEventListener)`:
 * one listener instead of one per row, and it keeps working for rows the page
 * renders later. Disabled buttons are skipped here so no caller repeats the
 * double-click guard, and (#1224) each BUTTON is single-flight: a click while
 * its own handler is pending is ignored. Other buttons stay independent, so two
 * rows of one table can still act at once.
 */
export function onAction(
  selector: string,
  handler: (button: HTMLButtonElement) => void | Promise<void>
): void {
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const button = target.closest(selector);
    if (!(button instanceof HTMLButtonElement) || button.disabled) return;

    void singleFlight.run(button, () => handler(button));
  });

  markDelegationReady();
}

/**
 * The attribute that says at least one delegated listener is attached.
 *
 * ## The window it makes visible
 *
 * These listeners live on `document` and only exist once the page's module has
 * run. Astro emits component scripts as `<script type="module">`, which is
 * deferred — so between first paint and that execution, every delegated admin
 * control is in the DOM, looks enabled, and does NOTHING when clicked. No
 * request, no message, no error: the click is discarded by a document that is
 * not listening yet.
 *
 * On a normal connection that window is tens of milliseconds. It is not
 * nothing: it is why `tests/e2e/admin-users.e2e.ts` was intermittently red, and
 * a slow connection makes it a real operator experience — press Assign, watch
 * nothing happen, press it again.
 *
 * This marker does not close the window; closing it would mean gating 76
 * controls that share no selector convention, which risks disabling things that
 * work without JavaScript. What it does is make the window **observable**, so a
 * test can wait for readiness instead of racing it, and so the next person to
 * meet this has something to look at rather than a timeout.
 */
export const ADMIN_DELEGATION_READY_ATTRIBUTE = "data-admin-delegation-ready";

function markDelegationReady(): void {
  // Idempotent: `onAction` is called many times per page (up to a dozen on the
  // larger screens) and every call attaches a real listener, so the FIRST one
  // is the honest moment to say the page can hear a click.
  document.documentElement.setAttribute(
    ADMIN_DELEGATION_READY_ATTRIBUTE,
    "true"
  );
}

/**
 * The lifecycle every admin mutation shares: lock the control, clear the
 * message, send, reload on success, otherwise say what went wrong and unlock.
 *
 * `failure` is a plain string when one sentence covers every way the call can
 * fail, or a function when a particular `errorCode` deserves its own — which
 * is the only part of this a page genuinely has to decide.
 *
 * There is deliberately no `unlock()` on the success path. The page is being
 * replaced; restoring the button first would flash the old label and briefly
 * re-arm a control whose row is about to disappear. {@link holdForNavigation}
 * says the same to the in-flight guard, which would otherwise re-arm the form
 * when this handler's promise resolves a moment before the reload lands.
 */
export async function mutateAndReload(
  button: HTMLButtonElement | null,
  box: MessageBox,
  send: () => Promise<MutationOutcome>,
  failure: string | ((errorCode: string | null) => string),
  // The admin layout renders the reader's words for this on <body>, because a
  // script cannot translate. Without that attribute the English one is shown.
  busyLabel = globalThis.document?.body?.dataset.msgBusy ?? "Please wait…"
): Promise<void> {
  box.clear();
  const unlock = button ? lockElement(button, busyLabel) : () => {};

  const result = await send();

  if (result.ok) {
    holdForNavigation();
    window.location.reload();
    return;
  }

  box.show(typeof failure === "string" ? failure : failure(result.errorCode));
  unlock();
}
