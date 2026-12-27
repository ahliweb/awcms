/**
 * Reads the person a ban or an erasure is about (Issue #2347): exactly one of a
 * number and Meta's business-scoped user id. Both at once would say that they
 * belong together, which is kept nowhere (ADR-0150).
 */
import type { WhatsappRecipientIdentifier } from "../../_shared/ports/whatsapp-delivery-port";
import { isBusinessScopedUserId } from "../domain/meta-cloud-policy";
import { resolveWhatsappDefaultCountryCode } from "../domain/whatsapp-config";
import {
  normalizePhoneNumber,
  type RecipientValue
} from "../domain/whatsapp-recipient";

export function readRecipientIdentifier(
  input: WhatsappRecipientIdentifier,
  env?: NodeJS.ProcessEnv
):
  | ({ valid: true } & RecipientValue)
  | {
      valid: false;
      outcome: "invalid_phone" | "invalid_user_id";
      reason: string;
    } {
  if (input.userId !== undefined) {
    return input.phone === undefined && isBusinessScopedUserId(input.userId)
      ? { valid: true, kind: "user_id", value: input.userId }
      : {
          valid: false,
          outcome: "invalid_user_id",
          reason:
            "userId must be a business-scoped user id, without a phone number."
        };
  }

  const phone = normalizePhoneNumber(
    input.phone,
    resolveWhatsappDefaultCountryCode(env)
  );

  return phone.valid
    ? { valid: true, kind: "phone", value: phone.e164 }
    : { valid: false, outcome: "invalid_phone", reason: phone.reason };
}
