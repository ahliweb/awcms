import { describe, expect, test } from "bun:test";

import {
  CORRELATION_ID_MAX_LENGTH,
  resolveCorrelationIdValue
} from "../src/lib/logging/correlation-id";

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function expectRegenerated(incoming: string | null): void {
  const result = resolveCorrelationIdValue(incoming);
  expect(result).toMatch(UUID_SHAPE);
  expect(result).not.toBe(incoming);
}

describe("resolveCorrelationIdValue (Issue #1959)", () => {
  test("regenerates when the header is absent, empty, or whitespace only", () => {
    expectRegenerated(null);
    expectRegenerated("");
    expectRegenerated("        ");
  });

  test("regenerates a value over 64 characters", () => {
    expectRegenerated("a".repeat(CORRELATION_ID_MAX_LENGTH + 1));
    expectRegenerated("a".repeat(10_000));
  });

  test("regenerates a value under 8 characters", () => {
    expectRegenerated("abc");
    expectRegenerated("a".repeat(7));
  });

  test("regenerates a value with control characters (header injection class)", () => {
    // CR/LF is the response-splitting / log-forging vector.
    expectRegenerated("abcdefgh\r\nSet-Cookie: x=1");
    expectRegenerated("abcdefgh\n");
    expectRegenerated("abcdefgh\u0000");
    expectRegenerated("abcd efgh");
    expectRegenerated("abcdefgh<script>");
  });

  test("passes a valid value through byte for byte, with no trim or case folding", () => {
    for (const value of [
      "123e4567-e89b-12d3-a456-426614174000",
      "ABCdef12-Req_ID.v2:trace",
      "a".repeat(8),
      "A".repeat(CORRELATION_ID_MAX_LENGTH)
    ]) {
      expect(resolveCorrelationIdValue(value)).toBe(value);
    }
  });

  test("a generated UUID is itself accepted on the next hop", () => {
    const generated = resolveCorrelationIdValue(null);
    expect(resolveCorrelationIdValue(generated)).toBe(generated);
  });
});
