import { getSettings } from './settings.js';
import { sha256 } from '../utils/id.js';

/**
 * Idle session timeout (ทก. 2.10.1.11 "ระยะเวลา Session/Timeout", user decision 2026-12-15).
 *
 * A session that shows no user activity for `sessionTimeoutMinutes` (Settings page) is
 * refused with 401 SESSION_IDLE, even if its JWT is still valid. JWT_EXPIRES_IN stays the
 * hard upper limit for any session, active or not.
 *
 * What counts as activity: signing in, any request that changes something (non-GET), and
 * POST /api/auth/activity, which the browser sends while someone is moving the mouse or
 * typing. Background GETs (auto refresh, the SSE stream) do NOT count, otherwise a tab left
 * open on the Dashboard would never time out.
 *
 * Kept in memory: a server restart starts every session's idle clock again. That errs on
 * the side of letting a user keep working, and the JWT expiry still applies.
 */

/** The browser pings at most every 30 s; this slack keeps the server from expiring first. */
const GRACE_MS = 60_000;
const SETTINGS_CACHE_MS = 30_000;

// at = last activity; idle = this token already timed out and must stay refused
const sessions = new Map<string, { at: number; idle: boolean }>();
let cachedMinutes: number | null = null;
let cachedAt = 0;

const keyOf = (token: string): string => sha256(token).slice(0, 40);

export const idleTimeoutMinutes = async (): Promise<number> => {
  if (cachedMinutes === null || Date.now() - cachedAt > SETTINGS_CACHE_MS) {
    cachedMinutes = (await getSettings()).sessionTimeoutMinutes;
    cachedAt = Date.now();
  }
  return cachedMinutes;
};

/** Settings page saved a new value: use it straight away instead of after the cache expires. */
export const setIdleTimeoutMinutes = (minutes: number): void => {
  cachedMinutes = minutes;
  cachedAt = Date.now();
};

export const touchSession = (token: string): void => {
  const key = keyOf(token);
  // A timed-out token cannot be revived by activity; only a new sign-in helps
  if (sessions.get(key)?.idle) return;
  sessions.set(key, { at: Date.now(), idle: false });
};

/**
 * True when this token has been idle past the timeout. A token not seen before (first
 * request after a server restart) starts its clock now instead of being refused.
 */
export const isSessionIdle = async (token: string): Promise<boolean> => {
  const key = keyOf(token);
  const entry = sessions.get(key);
  if (!entry) {
    sessions.set(key, { at: Date.now(), idle: false });
    return false;
  }
  if (entry.idle) return true;
  const limitMs = (await idleTimeoutMinutes()) * 60_000 + GRACE_MS;
  if (Date.now() - entry.at > limitMs) {
    // Remembered as timed out (not deleted), or the next request would look like a new session
    sessions.set(key, { at: Date.now(), idle: true });
    return true;
  }
  return false;
};

// Forget sessions untouched for a week; their JWT (JWT_EXPIRES_IN, 12h by default) has expired by then
setInterval(() => {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [key, entry] of sessions) if (entry.at < cutoff) sessions.delete(key);
}, 10 * 60 * 1000).unref();
