import React from 'react';
import { Check, X } from 'lucide-react';
import { useLanguage } from '../../context/LanguageContext';
import { PASSWORD_RULES } from '../../utils/password-policy';

/** Live list of the password rules: hidden until typing starts, then green or red per rule. */
export const PasswordChecklist: React.FC<{ password: string }> = ({ password }) => {
  const { t } = useLanguage();
  // Nothing to show before the first keystroke; the list appears once typing starts
  if (password.length === 0) return null;

  return (
    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1 text-[11px]" aria-live="polite">
      {PASSWORD_RULES.map(rule => {
        const ok = rule.test(password);
        const color = ok
          ? 'text-emerald-600 dark:text-emerald-400'
          : 'text-rose-600 dark:text-rose-400';
        return (
          <li key={rule.key} className={`flex items-center gap-1.5 ${color}`}>
            {!ok ? <X className="w-3 h-3 shrink-0" /> : <Check className="w-3 h-3 shrink-0" />}
            <span>{t(rule.key)}</span>
          </li>
        );
      })}
    </ul>
  );
};
