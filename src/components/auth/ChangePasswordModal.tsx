import React, { useState } from 'react';
import { KeyRound, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { isStrongPassword } from '../../utils/password-policy';
import { PasswordChecklist } from './PasswordChecklist';

/**
 * Change the signed-in user's own password (ทก. 2.3.6.1). Any role may do this; the server
 * checks the current password again and applies the same strength rules as sign-up.
 */
export const ChangePasswordModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { changePassword } = useAuth();
  const { t } = useLanguage();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (!isStrongPassword(next)) {
      setError(t('passwordWeak'));
      return;
    }
    if (next !== confirm) {
      setError(t('passwordsDoNotMatch'));
      return;
    }
    setBusy(true);
    const result = await changePassword(current, next);
    setBusy(false);
    if (result.success) {
      setCurrent('');
      setNext('');
      setConfirm('');
      setDone(true);
    } else {
      setError(result.error ?? t('changePasswordFailed'));
    }
  };

  const field =
    'w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500';
  const label = 'block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1';

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-md rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-2xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-700">
          <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900 dark:text-white">
            <KeyRound className="w-4 h-4 text-cyan-500" />
            {t('changePasswordTitle')}
          </h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200" aria-label={t('cancel')}>
            <X className="w-4 h-4" />
          </button>
        </div>

        {done ? (
          <div className="p-5 space-y-4">
            <p className="text-sm text-emerald-600 dark:text-emerald-400">{t('passwordChanged')}</p>
            <button
              onClick={onClose}
              className="w-full px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-700 text-white text-sm font-medium"
            >
              {t('cancel')}
            </button>
          </div>
        ) : (
          <form onSubmit={submit} className="p-5 space-y-3">
            <div>
              <label className={label}>{t('currentPassword')}</label>
              <input type="password" autoComplete="current-password" value={current} onChange={e => setCurrent(e.target.value)} className={field} required />
            </div>
            <div>
              <label className={label}>{t('newPassword')}</label>
              <input type="password" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} className={field} required />
            </div>
            <PasswordChecklist password={next} />
            <div>
              <label className={label}>{t('confirmPassword')}</label>
              <input type="password" autoComplete="new-password" value={confirm} onChange={e => setConfirm(e.target.value)} className={field} required />
            </div>
            {error && <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p>}
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700/40"
              >
                {t('cancel')}
              </button>
              <button
                type="submit"
                disabled={busy || !current || !next || !confirm}
                className="flex-1 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-700 disabled:opacity-50 text-white text-sm font-medium"
              >
                {t('save')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
