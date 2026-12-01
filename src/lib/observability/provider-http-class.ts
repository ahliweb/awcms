/**
 * Provider HTTP status class counter (Issue #1412, the 429/5xx remainder).
 *
 * `provider_call_total` only knows success/failure; an operator facing an
 * outage needs to tell "the provider is rate-limiting / failing" (429, 5xx)
 * from "our request is wrong" (other 4xx). The class is a CLOSED four-value
 * enum so neither the raw status, a body nor a provider retry hint can reach a label.
 * 2xx/3xx emit nothing (provider_call_total already counts success).
 *
 * Pure and additive: it does not touch the circuit breaker or any decision.
 */
import { deriveProviderFamilyLabel } from "../database/circuit-breaker";
import { recordCounter } from "./metrics-port";

export type ProviderHttpStatusClass = "429" | "5xx" | "4xx" | "other";

/** Returns null for a success/redirect (not counted). Non-integers and out-of-range values are "other". */
export function classifyProviderHttpStatus(
  status: number
): ProviderHttpStatusClass | null {
  if (!Number.isInteger(status)) return "other";
  if (status >= 200 && status < 400) return null;
  if (status === 429) return "429";
  if (status >= 500 && status <= 599) return "5xx";
  if (status >= 400 && status < 500) return "4xx";
  return "other";
}

export function recordProviderHttpStatusClass(
  providerKey: string,
  status: number
): void {
  const statusClass = classifyProviderHttpStatus(status);

  if (statusClass === null) return;

  recordCounter("provider_call_http_class_total", {
    provider: deriveProviderFamilyLabel(providerKey),
    statusClass
  });
}
