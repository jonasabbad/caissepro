import type { FastifyRequest } from 'fastify';
import { HttpError } from './errors.js';

/**
 * Brute-force protection for password checks (sign-in, unlocking the till, changing the password…).
 * Counts failed attempts per key over a sliding window: once `max` failures are reached, further attempts for that
 * key are refused (429) until the oldest failure leaves the window. A success clears the key.
 * In memory: the API runs as one process; a restart only gives attackers a fresh window, never wrong data.
 */
export class FailureLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  private recent(key: string, now = Date.now()) {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** Throws 429 when the key is locked. */
  check(key: string) {
    const list = this.recent(key);
    if (list.length >= this.max) {
      const retryAfter = Math.max(1, Math.ceil((list[0] + this.windowMs - Date.now()) / 1000));
      const err = new HttpError(429, `Trop de tentatives. Réessayez dans ${Math.ceil(retryAfter / 60)} min.`, 'TOO_MANY_ATTEMPTS');
      (err as HttpError & { retryAfter?: number }).retryAfter = retryAfter;
      throw err;
    }
  }

  fail(key: string) {
    const list = this.recent(key);
    list.push(Date.now());
    this.hits.set(key, list);
    if (this.hits.size > 50_000) this.sweep();
  }

  /** True when the key is refused right now. */
  locked(key: string) {
    return this.recent(key).length >= this.max;
  }

  reset(key: string) {
    this.hits.delete(key);
  }

  private sweep() {
    const now = Date.now();
    for (const key of [...this.hits.keys()]) this.recent(key, now);
  }

  /** Tests only. */
  clear() {
    this.hits.clear();
  }
}

const MIN = 60_000;
/** Per account: 10 wrong passwords in 15 minutes lock that account's sign-in for the rest of the window. */
export const accountFailures = new FailureLimiter(10, 15 * MIN);
/** Per client address: 50 failures in 15 minutes (password spraying across many accounts). */
export const ipFailures = new FailureLimiter(50, 15 * MIN);
/** Refresh-token guesses, per address. */
export const tokenFailures = new FailureLimiter(30, 15 * MIN);

/** Money-moving actions at the till (exchanges): 20 per minute per account. */
export const actionAttempts = new FailureLimiter(20, MIN);
/** Counts one action for the key and refuses (429) beyond the limit. */
export function actionLimit(key: string) {
  actionAttempts.check(key);
  actionAttempts.fail(key);
}

export const clientIp = (req: FastifyRequest) => req.ip || 'unknown';

/**
 * Behind a reverse proxy that is not declared (TRUST_PROXY), every request comes from the proxy's loopback address:
 * counting per address would then lock everybody out at once, so only the per-account limit applies.
 */
const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'unknown';
export const ipKey = (req: FastifyRequest) => (isLoopback(clientIp(req)) ? null : `ip:${clientIp(req)}`);

/** Runs a password / secret check under both limits; `ok` false records a failure, true clears the account. */
export async function guarded<T>(req: FastifyRequest, account: string, attempt: () => Promise<{ ok: boolean; value: T }>) {
  const ip = ipKey(req);
  const acc = `acct:${account.toLowerCase()}`;
  if (ip) ipFailures.check(ip);
  accountFailures.check(acc);
  const r = await attempt();
  if (r.ok) accountFailures.reset(acc);
  else {
    accountFailures.fail(acc);
    if (ip) ipFailures.fail(ip);
  }
  return r;
}

/** Uploads (CP-18): 120 files per 10 minutes per business. */
export const uploadAttempts = new FailureLimiter(120, 10 * MIN);
export function uploadLimit(tenantId: string) {
  uploadAttempts.check(`upload:${tenantId}`);
  uploadAttempts.fail(`upload:${tenantId}`);
}
