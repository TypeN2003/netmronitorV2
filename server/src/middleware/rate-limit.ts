import type { Response } from 'express';
import { HttpError } from './auth.js';

/**
 * In-memory attempt limiter for the sign-in and password-reset endpoints.
 *
 * The site is published on the internet (Tailscale Funnel), so guessing passwords or reset
 * codes must be slow. A key is blocked once it has `max` recorded failures inside `windowMs`;
 * it unblocks when the oldest failure ages out. State is per process, so a restart clears it,
 * which is acceptable for a single-instance deployment.
 */
export interface AttemptLimiter {
  /** Throws 429 (with Retry-After) when the key is blocked. */
  check(key: string, res: Response): void;
  /** Record one failed attempt. */
  fail(key: string): void;
  /** Forget a key, e.g. after a successful sign-in. */
  reset(key: string): void;
}

export const createAttemptLimiter = (opts: { windowMs: number; max: number }): AttemptLimiter => {
  const hits = new Map<string, number[]>();

  const live = (key: string, now: number): number[] => {
    const recent = (hits.get(key) ?? []).filter(t => now - t < opts.windowMs);
    if (recent.length > 0) hits.set(key, recent);
    else hits.delete(key);
    return recent;
  };

  // Drop keys nobody is hitting any more so the map cannot grow without bound
  setInterval(() => {
    const now = Date.now();
    for (const key of [...hits.keys()]) live(key, now);
  }, opts.windowMs).unref();

  return {
    check(key, res) {
      const now = Date.now();
      const recent = live(key, now);
      if (recent.length >= opts.max) {
        const retryAfterSec = Math.max(1, Math.ceil((recent[0] + opts.windowMs - now) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        throw new HttpError(
          429,
          `Too many failed attempts. Try again in ${Math.ceil(retryAfterSec / 60)} minute(s).`,
          'RATE_LIMITED'
        );
      }
    },
    fail(key) {
      const now = Date.now();
      const recent = live(key, now);
      recent.push(now);
      hits.set(key, recent);
    },
    reset(key) {
      hits.delete(key);
    },
  };
};

const WINDOW_MS = 15 * 60 * 1000;

/** Per account: slows a targeted guess no matter how many addresses it comes from. */
export const loginByAccount = createAttemptLimiter({ windowMs: WINDOW_MS, max: 10 });
/** Per client address: slows one source trying many accounts. */
export const loginByIp = createAttemptLimiter({ windowMs: WINDOW_MS, max: 50 });
/** Wrong reset codes per e-mail address (a 6-character code must not be brute-forceable). */
export const resetCodeByEmail = createAttemptLimiter({ windowMs: WINDOW_MS, max: 5 });
export const resetCodeByIp = createAttemptLimiter({ windowMs: WINDOW_MS, max: 30 });
/** Every reset-mail request counts (not only failures): each one sends an e-mail. */
export const forgotByIp = createAttemptLimiter({ windowMs: WINDOW_MS, max: 10 });
