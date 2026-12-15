import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { api } from '../../services/api';

/**
 * Idle session timeout (ทก. 2.10.1.11, user decision 2026-12-15).
 *
 * Signs the user out after `sessionTimeoutMinutes` (Settings page) with no mouse, keyboard,
 * scroll or touch activity, and shows a countdown for the last minute. While someone is
 * active it tells the server (POST /api/auth/activity, at most every 30 s), so the server
 * also refuses an idle token (services/session-activity.ts) and cannot be bypassed by
 * calling the API directly. Background refreshes are not activity.
 */
const PING_EVERY_MS = 30_000;
const ACTIVITY_EVENTS = ['mousemove', 'mousedown', 'keydown', 'wheel', 'scroll', 'touchstart'] as const;

export const IdleWatcher: React.FC = () => {
  const { currentUser, endSession, logout } = useAuth();
  const { t } = useLanguage();

  const [timeoutMs, setTimeoutMs] = useState<number | null>(null);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const lastActivity = useRef(Date.now());
  const lastPing = useRef(0);

  const ping = useCallback(() => {
    lastPing.current = Date.now();
    api.auth
      .activity()
      .then(({ idleTimeoutMinutes }) => setTimeoutMs(idleTimeoutMinutes * 60_000))
      // A 401 here is handled by the API client (it ends the session)
      .catch(() => undefined);
  }, []);

  // Start of a session: count from now and learn the timeout
  useEffect(() => {
    if (!currentUser) return;
    lastActivity.current = Date.now();
    ping();
  }, [currentUser?.id, ping]);

  // Record activity; tell the server at most every 30 s
  useEffect(() => {
    if (!currentUser) return;
    const onActivity = () => {
      lastActivity.current = Date.now();
      if (Date.now() - lastPing.current > PING_EVERY_MS) ping();
    };
    ACTIVITY_EVENTS.forEach(name => window.addEventListener(name, onActivity, { passive: true, capture: true }));
    return () => ACTIVITY_EVENTS.forEach(name => window.removeEventListener(name, onActivity, { capture: true }));
  }, [currentUser?.id, ping]);

  // Once a second: warn in the last minute, sign out at zero
  useEffect(() => {
    if (!currentUser || !timeoutMs) return;
    const warnMs = Math.min(60_000, timeoutMs / 2);
    const timer = setInterval(() => {
      const left = timeoutMs - (Date.now() - lastActivity.current);
      if (left <= 0) {
        setSecondsLeft(null);
        endSession('idle_timeout');
      } else if (left <= warnMs) {
        setSecondsLeft(Math.ceil(left / 1000));
      } else {
        setSecondsLeft(null);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [currentUser?.id, timeoutMs, endSession]);

  if (!currentUser || secondsLeft === null) return null;

  return (
    <div className="fixed inset-0 z-[70] bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4" role="alertdialog" aria-live="assertive">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-sm w-full p-5 shadow-2xl space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-amber-500/10 text-amber-500 flex items-center justify-center shrink-0">
            <Clock className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-bold text-slate-900 dark:text-white text-sm">{t('idleWarnTitle')}</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t('idleWarnBody').replace('{s}', String(secondsLeft))}
            </p>
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={logout}
            className="px-3.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold"
          >
            {t('idleLogoutNow')}
          </button>
          <button
            type="button"
            onClick={() => {
              lastActivity.current = Date.now();
              setSecondsLeft(null);
              ping();
            }}
            className="px-4 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold shadow-sm"
          >
            {t('idleStay')}
          </button>
        </div>
      </div>
    </div>
  );
};
