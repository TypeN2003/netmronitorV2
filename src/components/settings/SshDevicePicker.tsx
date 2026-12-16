import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { useLanguage } from '../../context/LanguageContext';
import type { NetworkDevice } from '../../types';

interface SshDevicePickerProps {
  devices: NetworkDevice[];
  value: string;
  onChange: (deviceId: string) => void;
}

/**
 * Device picker for the SSH config pull (ทก. 2.3.8.2). A plain <select> becomes a long
 * scroll once the faculty has dozens of switches, so this one filters as you type
 * (name, IP or type). Devices the pull cannot talk to (servers, non-Cisco) are left
 * out with a count; devices without an SSH login are listed but disabled.
 */
export const SshDevicePicker: React.FC<SshDevicePickerProps> = ({ devices, value, onChange }) => {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const supported = useMemo(() => devices.filter(d => d.sshPullSupported !== false), [devices]);
  const hiddenCount = devices.length - supported.length;
  const selected = devices.find(d => d.id === value);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return supported
      .filter(d => !q || `${d.name} ${d.ip} ${d.type}`.toLowerCase().includes(q))
      .sort((a, b) => Number(Boolean(b.canSsh)) - Number(Boolean(a.canSsh)) || a.name.localeCompare(b.name));
  }, [supported, query]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    setHighlight(Math.max(0, matches.findIndex(d => d.canSsh)));
  }, [matches]);

  const choose = (device: NetworkDevice) => {
    if (!device.canSsh) return;
    onChange(device.id);
    setOpen(false);
    setQuery('');
  };

  const move = (step: number) => {
    if (matches.length === 0) return;
    let next = highlight;
    for (let i = 0; i < matches.length; i++) {
      next = (next + step + matches.length) % matches.length;
      if (matches[next].canSsh) break;
    }
    setHighlight(next);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open && (e.key === 'ArrowDown' || e.key === 'Enter')) {
      setOpen(true);
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowDown') {
      move(1);
      e.preventDefault();
    } else if (e.key === 'ArrowUp') {
      move(-1);
      e.preventDefault();
    } else if (e.key === 'Enter') {
      if (matches[highlight]) choose(matches[highlight]);
      e.preventDefault();
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className="relative min-w-[280px] lg:w-80">
      <div
        className="flex items-center gap-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-2 focus-within:ring-2 focus-within:ring-cyan-500"
        onClick={() => {
          setOpen(true);
          inputRef.current?.focus();
        }}
      >
        <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        <input
          ref={inputRef}
          value={open ? query : selected ? `${selected.name} (${selected.ip})` : ''}
          onChange={e => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder={selected && open ? `${selected.name} (${selected.ip})` : t('sshPullSearch')}
          role="combobox"
          aria-expanded={open}
          aria-label={t('sshPullPick')}
          className="flex-1 min-w-0 bg-transparent text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
        />
        <ChevronDown className={`w-3.5 h-3.5 text-slate-400 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </div>

      {open && (
        <div className="absolute z-30 mt-1 w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg shadow-xl overflow-hidden">
          <ul role="listbox" className="max-h-64 overflow-y-auto py-1">
            {matches.length === 0 && (
              <li className="px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400">{t('sshPullNoMatch')}</li>
            )}
            {matches.map((d, i) => (
              <li
                key={d.id}
                role="option"
                aria-selected={d.id === value}
                aria-disabled={!d.canSsh}
                onMouseEnter={() => d.canSsh && setHighlight(i)}
                onMouseDown={e => {
                  e.preventDefault();
                  choose(d);
                }}
                className={`px-3 py-1.5 flex items-center justify-between gap-3 text-xs ${
                  !d.canSsh
                    ? 'text-slate-400 dark:text-slate-600 cursor-not-allowed'
                    : i === highlight
                      ? 'bg-cyan-50 dark:bg-cyan-950/50 text-cyan-800 dark:text-cyan-200 cursor-pointer'
                      : 'text-slate-800 dark:text-slate-200 cursor-pointer'
                } ${d.id === value ? 'font-semibold' : ''}`}
              >
                <span className="min-w-0 truncate">
                  {d.name} <span className="ml-1.5 font-mono text-[11px] opacity-70">{d.ip}</span>
                </span>
                <span className="shrink-0 text-[10px] opacity-70">{d.canSsh ? d.type : t('sshPullNoLogin')}</span>
              </li>
            ))}
          </ul>
          {hiddenCount > 0 && (
            <div className="px-3 py-1.5 border-t border-slate-100 dark:border-slate-800 text-[10px] text-slate-500 dark:text-slate-400">
              {t('sshPullHiddenUnsupported').replace('{n}', String(hiddenCount))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
