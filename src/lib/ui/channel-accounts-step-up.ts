/**
 * The inline step-up field of a channel-account form (Issue #1154): registering,
 * disconnecting and revoking. The endpoint decides whether a step-up is needed
 * (`403 STEP_UP_REQUIRED`); this only asks for the code IN THE FORM (no browser
 * dialog, ADR-0125), sends it to `auth/mfa/step-up` and lets the same button be
 * pressed again. The form keeps its values, and the code leaves its field as soon
 * as it was sent.
 *
 * Markup: `#{id}-stepup` (hidden box) around `#{id}-stepup-code`.
 */
import { sendJson } from "./admin-form-client";

type Outcome = { ok: boolean; errorCode: string | null };

/** The refusals a (new) code answers; every other outcome closes the field. */
const CODE_REFUSALS = new Set([
  "STEP_UP_REQUIRED",
  "MFA_INVALID_CODE",
  "MFA_LOCKED"
]);

export function createStepUpField(id: string) {
  function elements() {
    const box = document.getElementById(`${id}-stepup`);
    const input = document.getElementById(`${id}-stepup-code`);

    return {
      box,
      input: input instanceof HTMLInputElement ? input : null
    };
  }

  return {
    /** The field is open and empty: nothing is sent, and the field is focused. */
    missing(): boolean {
      const { box, input } = elements();

      if (!box || box.hidden || !input || input.value.trim() !== "") {
        return false;
      }

      input.focus();

      return true;
    },

    /** Steps up with the typed code, if the field is open, then runs `mutate`. */
    async run<T extends Outcome>(
      mutate: () => Promise<T>
    ): Promise<T | Outcome> {
      const { box, input } = elements();
      const code = box && !box.hidden && input ? input.value.trim() : "";

      if (code !== "") {
        const verified = await sendJson("POST", "/api/v1/auth/mfa/step-up", {
          code
        });

        if (input) input.value = "";
        if (!verified.ok) return verified;
      }

      return mutate();
    },

    /**
     * Opens or closes the field for a refusal. `true` when a code is asked for;
     * the caller then shows its message and the field already has focus after
     * `focus()`.
     */
    asks(errorCode: string | null): boolean {
      const { box, input } = elements();
      const asking = errorCode !== null && CODE_REFUSALS.has(errorCode);

      if (box) box.hidden = !asking;

      if (input) {
        if (errorCode === "MFA_INVALID_CODE") {
          input.setAttribute("aria-invalid", "true");
        } else {
          input.removeAttribute("aria-invalid");
        }
      }

      return asking && box !== null;
    },

    focus(): void {
      elements().input?.focus();
    }
  };
}
