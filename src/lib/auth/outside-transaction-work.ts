/**
 * Work that must run BETWEEN two database transactions (Issue #1962).
 *
 * argon2id holds 64 MiB and a CPU core for tens to hundreds of milliseconds.
 * Run inside a transaction it also holds a pool connection and a work-class
 * slot (and any row lock the transaction took) for that whole time, so every
 * request path that verifies or hashes a password does it between two short
 * transactions instead:
 *
 * 1. pass 1 reads what has to be verified or hashed and writes nothing;
 * 2. the work runs with no transaction open, under the `auth_hash` gate;
 * 3. pass 2 re-reads everything it decides on, UNDER ROW LOCKS where the answer
 *    must stay true until COMMIT, compares it with what the work was done
 *    against, and writes.
 *
 * A handler asks for step 2 by RETURNING an {@link OutsideTransactionWork}
 * instead of a `Response`; {@link runWithOutsideWork} (which the tenant route
 * factories and the few hand-written routes use) runs it and calls the handler
 * again with the result as its `proof`. The handler is therefore run up to
 * twice per request, so pass 1 must not write anything it cannot afford to see
 * committed (it returns the work request, which COMMITs the transaction), and
 * pass 2 must treat the proof as a CLAIM: the proof says "this password
 * matched THIS stored hash", never "this person is authenticated".
 */
import {
  PasswordHashBusyError,
  passwordHashBusyResponse
} from "./password-hash-gate";

export class OutsideTransactionWork<TProof> {
  readonly run: (signal: AbortSignal | undefined) => Promise<TProof>;

  constructor(run: (signal: AbortSignal | undefined) => Promise<TProof>) {
    this.run = run;
  }
}

export function isOutsideTransactionWork(
  value: unknown
): value is OutsideTransactionWork<unknown> {
  return value instanceof OutsideTransactionWork;
}

/**
 * Runs `transaction` (a function that opens ONE transaction and returns what
 * the handler returned), then, if it asked for outside work, runs that work and
 * runs `transaction` again with the proof.
 *
 * - A saturated `auth_hash` gate answers `503 AUTH_BUSY` before anything was
 *   checked (the same answer the login path gives).
 * - Pass 2 asking for work again is a programming error, not a request error:
 *   it would loop, so it throws.
 */
export async function runWithOutsideWork<TProof>(
  transaction: (
    proof: TProof | undefined
  ) => Promise<Response | OutsideTransactionWork<TProof>>,
  signal: AbortSignal | undefined
): Promise<Response> {
  const first = await transaction(undefined);

  if (!isOutsideTransactionWork(first)) return first as Response;

  let proof: TProof;

  try {
    proof = await (first as OutsideTransactionWork<TProof>).run(signal);
  } catch (error) {
    if (error instanceof PasswordHashBusyError) {
      return passwordHashBusyResponse();
    }

    throw error;
  }

  const second = await transaction(proof);

  if (isOutsideTransactionWork(second)) {
    throw new Error(
      "A handler asked for outside-transaction work in its second pass."
    );
  }

  return second as Response;
}
