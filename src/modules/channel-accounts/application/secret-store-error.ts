/**
 * The error the channel secret store raises, in a file of its own with no
 * imports: a caller that only has to RECOGNISE the error (the OAuth hand-off
 * claim in `connection-directory.ts`) must not pull `secret-store.ts` into its
 * import closure, because that file resolves the channel key ring. A job that
 * is deliberately given no key ring (`channel-accounts:oauth-state:sweep`, Issue
 * #1215 N2) reaches `connection-directory.ts`; importing the class from
 * `secret-store.ts` would make it reach the ring reader too
 * (`tests/jobs-env-scoped-reach.test.ts`). `secret-store.ts` re-exports both
 * names, so every existing importer and `instanceof` check is unchanged.
 */

export type SecretStoreErrorCode =
  "KEY_RING_UNAVAILABLE" | "SECRET_NOT_FOUND" | "DECRYPT_FAILED";

/** The message is a fixed string per code: it can never carry a key or a value. */
export class SecretStoreError extends Error {
  readonly code: SecretStoreErrorCode;

  constructor(code: SecretStoreErrorCode) {
    super(
      code === "KEY_RING_UNAVAILABLE"
        ? "The channel secret key ring is not available."
        : code === "SECRET_NOT_FOUND"
          ? "The channel secret does not exist for this tenant."
          : "The channel secret cannot be decrypted."
    );
    this.name = "SecretStoreError";
    this.code = code;
  }
}
