/**
 * The ONE body reader of the worker routes (`/api/v1/omes/worker/*`),
 * ahliweb/awcms#1657 LOW-1 (the HMAC rule of #1143 L-5).
 *
 * The signature's body hash must cover the bytes the worker SENT. The routes
 * used to read capped TEXT, whose non-fatal decoder drops a BOM and turns each
 * invalid UTF-8 sequence into U+FFFD before the hash, so two different byte
 * strings could hash alike. Here the bytes are read under the same streaming
 * cap, the hash is taken over those bytes (`rawBody`), and the text the route
 * parses is decoded STRICTLY (`fatal: true`, `ignoreBOM: true`).
 *
 * A body that is not valid UTF-8 comes back with `text === ""`: every route
 * `JSON.parse`s the text first and answers its ordinary neutral rejection for a
 * parse failure, so a non-UTF-8 body is indistinguishable from malformed JSON
 * and never reaches `verifyWorkerEnvelope`. `tests/omes-control-worker-body-source.test.ts`
 * pins that every worker route reads its body through this function.
 */
import {
  BODY_SIZE_TIER_BYTES,
  readCappedBytes
} from "../../../lib/security/request-body-limit";
import { decodeStrictUtf8 } from "../domain/worker-identity";

export type WorkerRequestBody =
  | { tooLarge: true }
  | {
      tooLarge: false;
      /** The received bytes — the input of the signed body hash. */
      bytes: Uint8Array;
      /** Strictly decoded text; `""` when the bytes are not valid UTF-8. */
      text: string;
      validUtf8: boolean;
    };

export async function readWorkerRequestBody(
  request: Request
): Promise<WorkerRequestBody> {
  const read = await readCappedBytes(request, BODY_SIZE_TIER_BYTES.default);

  if (read.tooLarge) {
    return { tooLarge: true };
  }

  const text = decodeStrictUtf8(read.bytes);

  return {
    tooLarge: false,
    bytes: read.bytes,
    text: text ?? "",
    validUtf8: text !== null
  };
}
