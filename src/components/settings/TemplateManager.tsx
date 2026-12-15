import React, { useState } from 'react';
import { useLanguage } from '../../context/LanguageContext';
import { useConfirmDelete } from '../common/ConfirmDeleteDialog';
import { useNetworkData } from '../../context/NetworkDataContext';
import { useAuth } from '../../context/AuthContext';
import type { ConfigTemplate } from '../../types';
import { FileCode2, Plus, Pencil, Trash2, X, Loader2, CheckCircle2, XCircle } from 'lucide-react';

/**
 * Starting configurations for new devices (ทก. 2.3.8.3).
 *
 * They are offered in the "Create device from Config" dialog. Editing needs the
 * canImportConfig permission, the same one that gates importing a config.
 */

const FORMATS: ConfigTemplate['format'][] = ['cisco_ios', 'fortios', 'json', 'generic'];
const DEVICE_TYPES = ['Any', 'Router', 'Firewall', 'Core Switch', 'Distribution Switch', 'Edge Switch', 'Server'];

const inputClass =
  'w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500';

type Draft = Pick<ConfigTemplate, 'name' | 'description' | 'deviceType' | 'vendor' | 'format' | 'content'>;

const EMPTY: Draft = { name: '', description: '', deviceType: 'Edge Switch', vendor: 'Cisco Systems', format: 'cisco_ios', content: '' };

export const TemplateManager: React.FC = () => {
  const { t } = useLanguage();
  const { confirmDelete, deleteDialog } = useConfirmDelete();
  const { configTemplates, saveConfigTemplate, deleteConfigTemplate } = useNetworkData();
  const { currentUser } = useAuth();
  const canEdit = Boolean(currentUser?.permissions.canImportConfig);

  const [editing, setEditing] = useState<{ id?: string; draft: Draft } | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const flash = (ok: boolean, text: string) => {
    setNotice({ ok, text });
    setTimeout(() => setNotice(null), 3000);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setSaving(true);
    const result = await saveConfigTemplate(editing.draft, editing.id);
    setSaving(false);
    if (result.success) {
      flash(true, t('templateSaved'));
      setEditing(null);
    } else {
      flash(false, result.error ?? t('templateSaveFailed'));
    }
  };

  const remove = async (tpl: ConfigTemplate) => {
    const ok = await confirmDelete({
      title: t('deleteTemplateTitle'),
      details: [
        { label: t('templateName'), value: tpl.name },
        { label: t('delLabelType'), value: tpl.deviceType },
      ],
    });
    if (!ok) return;
    const result = await deleteConfigTemplate(tpl.id);
    flash(result.success, result.success ? t('templateDeleted') : result.error ?? t('templateSaveFailed'));
  };

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setEditing(prev => (prev ? { ...prev, draft: { ...prev.draft, [key]: value } } : prev));

  return (
    <div className="bg-white dark:bg-slate-900 p-5 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
      {deleteDialog}
      <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <FileCode2 className="w-4 h-4 text-cyan-500" />
            {t('templatesTitle')}
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{t('templatesSubtitle')}</p>
        </div>
        {canEdit && (
          <button
            onClick={() => setEditing({ draft: EMPTY })}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold"
          >
            <Plus className="w-3.5 h-3.5" />
            {t('templateAdd')}
          </button>
        )}
      </div>

      {notice && (
        <div
          className={`p-2.5 rounded-lg text-xs flex items-center gap-2 ${
            notice.ok ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300' : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300'
          }`}
        >
          {notice.ok ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
          {notice.text}
        </div>
      )}

      {configTemplates.length === 0 ? (
        <p className="text-xs text-slate-500 text-center py-4">{t('templatesEmpty')}</p>
      ) : (
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
              <th className="py-2 pr-3">{t('templateName')}</th>
              <th className="py-2 pr-3">{t('deviceType')}</th>
              <th className="py-2 pr-3">{t('templateFormat')}</th>
              <th className="py-2 pr-3">{t('templateUpdated')}</th>
              {canEdit && <th className="py-2" />}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {configTemplates.map(tpl => (
              <tr key={tpl.id}>
                <td className="py-2 pr-3">
                  <div className="font-semibold text-slate-800 dark:text-slate-100">{tpl.name}</div>
                  {tpl.description && <div className="text-[11px] text-slate-500">{tpl.description}</div>}
                </td>
                <td className="py-2 pr-3 text-slate-600 dark:text-slate-300">{tpl.deviceType}</td>
                <td className="py-2 pr-3 font-mono text-slate-600 dark:text-slate-300">{tpl.format}</td>
                <td className="py-2 pr-3 font-mono text-[11px] text-slate-500">
                  {tpl.updatedAt}
                  <div className="text-[10px]">{tpl.createdBy}</div>
                </td>
                {canEdit && (
                  <td className="py-2 text-right whitespace-nowrap">
                    <button
                      onClick={() => setEditing({ id: tpl.id, draft: { ...tpl } })}
                      title={t('templateEdit')}
                      className="p-1.5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => remove(tpl)}
                      title={t('templateDelete')}
                      className="p-1.5 rounded text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4" onClick={() => setEditing(null)}>
          <form
            onSubmit={save}
            onClick={e => e.stopPropagation()}
            className="w-full max-w-3xl max-h-[90vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xl p-5 space-y-3 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{editing.id ? t('templateEdit') : t('templateAdd')}</h3>
              <button type="button" onClick={() => setEditing(null)} className="text-slate-400 hover:text-slate-600">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block sm:col-span-2">
                <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('templateName')} *</span>
                <input required value={editing.draft.name} onChange={e => set('name', e.target.value)} className={inputClass} />
              </label>
              <label className="block sm:col-span-2">
                <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('templateDescription')}</span>
                <input value={editing.draft.description} onChange={e => set('description', e.target.value)} className={inputClass} />
              </label>
              <label className="block">
                <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('deviceType')}</span>
                <select value={editing.draft.deviceType} onChange={e => set('deviceType', e.target.value)} className={inputClass}>
                  {DEVICE_TYPES.map(type => (
                    <option key={type} value={type}>
                      {type}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('templateFormat')}</span>
                <select value={editing.draft.format} onChange={e => set('format', e.target.value as ConfigTemplate['format'])} className={inputClass}>
                  {FORMATS.map(format => (
                    <option key={format} value={format}>
                      {format}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block sm:col-span-2">
                <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('vendor')}</span>
                <input value={editing.draft.vendor} onChange={e => set('vendor', e.target.value)} className={inputClass} />
              </label>
              <label className="block sm:col-span-2">
                <span className="block mb-1 font-medium text-slate-600 dark:text-slate-400">{t('templateContent')} *</span>
                <textarea
                  required
                  rows={16}
                  value={editing.draft.content}
                  onChange={e => set('content', e.target.value)}
                  spellCheck={false}
                  className={`${inputClass} font-mono text-[11px] leading-relaxed`}
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button type="button" onClick={() => setEditing(null)} className="px-4 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
                {t('cancel')}
              </button>
              <button type="submit" disabled={saving} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold disabled:opacity-60">
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {t('save')}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
