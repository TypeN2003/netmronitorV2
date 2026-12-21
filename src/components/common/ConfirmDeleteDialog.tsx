import React, { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Trash2 } from 'lucide-react';
import { useLanguage } from '../../context/LanguageContext';

/** The word the user has to type before a delete goes through. */
export const DELETE_WORD = 'DELETE';

export interface DeleteRequest {
  /** Heading, e.g. "ลบอุปกรณ์?" */
  title: string;
  /** One line under the heading; defaults to "cannot be undone". */
  message?: string;
  /** What is about to go, shown in a box so the user can check it is the right one. */
  details: { label: string; value: string }[];
}

/**
 * Typed confirmation for every delete button (same look as the backup delete dialog).
 *
 *   const { confirmDelete, deleteDialog } = useConfirmDelete();
 *   if (!(await confirmDelete({ title, details }))) return;
 *   ...
 *   return <>{page}{deleteDialog}</>;
 *
 * Resolves true only after the user typed DELETE and pressed the button;
 * cancel, Esc or a click outside resolves false.
 */
export const useConfirmDelete = () => {
  const { t } = useLanguage();
  const [request, setRequest] = useState<DeleteRequest | null>(null);
  const [typed, setTyped] = useState('');
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const confirmDelete = useCallback((req: DeleteRequest) => {
    // A second request while one is open cancels the first
    resolver.current?.(false);
    setTyped('');
    setRequest(req);
    return new Promise<boolean>(resolve => {
      resolver.current = resolve;
    });
  }, []);

  const finish = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setRequest(null);
    setTyped('');
  };

  const wordOk = typed.trim().toUpperCase() === DELETE_WORD;
  const [before, after] = t('typeToConfirmDelete').split('{word}');

  // Portal to <body> at z-[100] so it sits above side panels (z-[70]) and toasts
  const deleteDialog = request ? createPortal(
    <div
      className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-[100] flex items-center justify-center p-4"
      onMouseDown={e => {
        if (e.target === e.currentTarget) finish(false);
      }}
      // Esc closes only this dialog; preventDefault keeps a panel underneath from closing too
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4 text-left"
      >
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 shrink-0 rounded-full bg-rose-500/10 text-rose-500 flex items-center justify-center">
            <Trash2 className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-bold text-slate-900 dark:text-white text-sm">{request.title}</h3>
            <p className="text-xs text-slate-500">{request.message ?? t('deleteCannotUndo')}</p>
          </div>
        </div>

        {request.details.length > 0 && (
          <div className="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs space-y-1 font-mono">
            {request.details.map(d => (
              <div key={d.label}>
                <span className="text-slate-500">{d.label}:</span>{' '}
                <span className="font-bold text-slate-800 dark:text-white break-all">{d.value}</span>
              </div>
            ))}
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor="confirm-delete-input" className="block text-xs text-slate-600 dark:text-slate-300">
            {before}
            <span className="font-mono font-bold text-rose-600 dark:text-rose-400">{DELETE_WORD}</span>
            {after}
          </label>
          <input
            id="confirm-delete-input"
            type="text"
            autoFocus
            autoComplete="off"
            value={typed}
            onChange={e => setTyped(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && wordOk) finish(true);
            }}
            placeholder={DELETE_WORD}
            className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-sm font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-rose-500/40 focus:border-rose-500"
          />
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => finish(false)}
            className="px-3.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            onClick={() => finish(true)}
            disabled={!wordOk}
            className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold shadow-sm disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-rose-600"
          >
            {t('deleteBackupPermanently')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  ) : null;

  return { confirmDelete, deleteDialog };
};
