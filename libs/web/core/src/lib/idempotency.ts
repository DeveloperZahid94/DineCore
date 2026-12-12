/** A fresh idempotency key per user intent (re-use it when retrying the SAME action). */
export const newIdempotencyKey = () => crypto.randomUUID();
