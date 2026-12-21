import React, { useEffect, useRef } from 'react';
import {
  X,
  Network,
  Terminal,
  RefreshCw,
  PauseCircle,
  PlayCircle,
  Edit,
  HardDrive,
  Trash2,
  AlertTriangle,
} from 'lucide-react';
import { useLanguage } from '../../context/LanguageContext';
import type { NetworkDevice, SystemSettings } from '../../types';
import { StatusReasonTag, snmpUnreadThisCycle } from './StatusReasonTag';
import { describeDeviceError } from '../../utils/device-error';

interface DeviceDetailPanelProps {
  device: NetworkDevice;
  statusBadge: React.ReactNode;
  /** Absent for a Viewer (withheld by the API) */
  ports: { up?: number; total?: number };
  formatMbps: (mbps?: number) => string;
  settings: Pick<SystemSettings, 'cpuThreshold' | 'ramThreshold' | 'tempThreshold'>;
  /** Admin or Engineer; Viewers get status only (ทก. 2.3.6.2.3) */
  canOperate: boolean;
  isAdmin: boolean;
  isPolling: boolean;
  onClose: () => void;
  onInspectPorts: () => void;
  onPollNow: () => void;
  onTogglePolling: () => void;
  onEdit: () => void;
  onBackup: () => void;
  onDelete: () => void;
}

/**
 * Click a device in the inventory: its details slide in from the right, with the
 * management actions underneath. Replaces the row of action icons in the table.
 */
export const DeviceDetailPanel: React.FC<DeviceDetailPanelProps> = ({
  device,
  statusBadge,
  ports,
  formatMbps,
  settings,
  canOperate,
  isAdmin,
  isPolling,
  onClose,
  onInspectPorts,
  onPollNow,
  onTogglePolling,
  onEdit,
  onBackup,
  onDelete,
}) => {
  const { t } = useLanguage();
  const closeRef = useRef<HTMLButtonElement>(null);

  // The parent passes a new onClose on every render. Keep the latest one in a ref so the
  // effects below run once: re-running them on each render pulled focus back to the close
  // button, out of the delete-confirmation box that opens on top of this panel.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Focus starts on the close button so the keyboard lands inside the panel
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // Esc closes, unless a dialog on top already used the key (it calls preventDefault)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const offline = device.status === 'offline';
  const paused = device.pollEnabled === false;
  const dash = (value?: string | null) => (value && value !== '-' ? value : '—');

  const Row: React.FC<{ label: string; children: React.ReactNode; tone?: string }> = ({ label, children, tone }) => (
    <div className="flex items-start justify-between gap-3 py-1.5">
      <dt className="text-slate-500 dark:text-slate-400 shrink-0">{label}</dt>
      <dd className={`text-right font-medium break-all ${tone ?? 'text-slate-800 dark:text-slate-100'}`}>{children}</dd>
    </div>
  );

  const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
    <section className="px-5 py-4 border-b border-slate-100 dark:border-slate-800">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">{title}</h3>
      <dl className="text-xs divide-y divide-slate-50 dark:divide-slate-800/60">{children}</dl>
    </section>
  );

  const actionClass =
    'flex items-center gap-2 px-3 py-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:border-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 transition-colors text-left';

  const over = (value: number | null | undefined, limit: number) =>
    typeof value === 'number' && value >= limit ? 'text-rose-600 dark:text-rose-400 font-bold' : undefined;
  // icmp_timeout / snmp_silent: nothing was read over SNMP, so the 0 the API sends means "unknown"
  const noSnmp = snmpUnreadThisCycle(device);
  const pct = (value?: number) => (noSnmp || typeof value !== 'number' ? '—' : `${value}%`);
  const ms = (value?: number) => (typeof value === 'number' && value > 0 ? `${value} ms` : '—');

  return (
    // z-[70]: above the alert toasts (z-[60]), which would otherwise cover the action buttons
    <div className="fixed inset-0 z-[70] flex justify-end" role="dialog" aria-modal="true" aria-label={device.name}>
      <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-[1px]" onClick={onClose} />

      <aside className="relative w-full max-w-md h-full bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-slate-900 dark:text-white truncate">{device.name}</h2>
            <div className="mt-0.5 flex items-center gap-2 text-xs">
              <span className="font-mono text-cyan-600 dark:text-cyan-400">{device.ip}</span>
              <span className="text-slate-300 dark:text-slate-600">·</span>
              {statusBadge}
            </div>
            <StatusReasonTag device={device} className="mt-1.5" />
          </div>
          <button
            ref={closeRef}
            onClick={onClose}
            aria-label={t('detailClose')}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {/* Why it is offline / what the agent did not report */}
          {device.lastError && canOperate && (
            <div className="mx-5 mt-4 p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-[11px] text-amber-800 dark:text-amber-300 flex gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{describeDeviceError(device.lastError, t)}</span>
            </div>
          )}

          <Section title={t('detailGeneral')}>
            <Row label={t('type')}>{device.type}</Row>
            <Row label={t('modelVendor')}>
              {dash(device.model)}
              <span className="block text-[10px] font-normal text-slate-400">{dash(device.vendor)}</span>
            </Row>
            <Row label={t('locationRack')}>
              {dash(device.location)}
              <span className="block text-[10px] font-normal text-slate-400">{dash(device.rack)}</span>
            </Row>
            <Row label={t('assetNumber')}>
              <span className="font-mono">{dash(device.assetNumber)}</span>
            </Row>
            <Row label={t('uptime')}>
              <span className="font-mono">{offline ? '—' : dash(device.uptime)}</span>
            </Row>
            {canOperate && (
              <>
                <Row label={t('macAddress')}>
                  <span className="font-mono">{dash(device.mac)}</span>
                </Row>
                <Row label={t('detailFirmware')}>{dash(device.firmware)}</Row>
              </>
            )}
          </Section>

          {/* CPU / RAM / temperature / traffic: Admin & Engineer only (ทก. 2.3.6.2.3) */}
          {canOperate && (
            <Section title={t('detailPerformance')}>
              <Row label={t('cpu')} tone={noSnmp ? undefined : over(device.cpu, settings.cpuThreshold)}>
                <span className="font-mono" title={noSnmp ? t('noSnmpReadThisCycle') : undefined}>{pct(device.cpu)}</span>
              </Row>
              <Row label={t('ram')} tone={noSnmp ? undefined : over(device.ram, settings.ramThreshold)}>
                <span className="font-mono" title={noSnmp ? t('noSnmpReadThisCycle') : undefined}>{pct(device.ram)}</span>
              </Row>
              <Row label={t('tempShort')} tone={noSnmp ? undefined : over(device.temp, settings.tempThreshold)}>
                <span className="font-mono" title={device.temp === null ? t('noTempSensor') : undefined}>
                  {typeof device.temp !== 'number' || noSnmp ? '—' : `${device.temp}°C`}
                </span>
              </Row>
              <Row label={t('trafficInOut')}>
                <span className="font-mono">
                  ↓ {noSnmp ? '—' : formatMbps(device.trafficInMbps)}
                  <span className="block">↑ {noSnmp ? '—' : formatMbps(device.trafficOutMbps)}</span>
                </span>
              </Row>
              <Row label={t('portsUp')}>
                <span className="font-mono">
                  <span className="text-emerald-600 dark:text-emerald-400">{ports.up ?? '—'}</span> / {ports.total ?? '—'}
                </span>
              </Row>
              {/* ICMP and SNMP are measured separately (ทก. 2.4.2.2) */}
              <Row label={t('icmpLatency')}>
                <span className="font-mono" title={device.icmpAlive === false ? t('noPingReply') : undefined}>
                  {device.icmpAlive === false ? t('noPingReply') : ms(device.pingMs)}
                </span>
              </Row>
              <Row label={t('snmpLatency')}>
                <span className="font-mono">{noSnmp ? '—' : ms(device.snmpMs)}</span>
              </Row>
              <Row label={t('detailSnmpVersion')}>
                <span className="font-mono">v{device.snmpVersion ?? '2c'}</span>
              </Row>
              <Row label={t('detailLastPolled')}>
                <span className="font-mono">{dash(device.lastPolledAt)}</span>
              </Row>
            </Section>
          )}

          {/* Management (ทก. Admin / Engineer); delete is Admin only */}
          {canOperate && (
            <section className="px-5 py-4">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2.5">{t('actions')}</h3>
              <div className="grid grid-cols-2 gap-2">
                <button onClick={onInspectPorts} className={actionClass}>
                  <Network className="w-4 h-4 shrink-0" />
                  {t('inspectPorts')}
                </button>
                {/* ssh:// is handled by tools/ssh-handler, which opens PuTTY */}
                {offline ? (
                  <span title={t('sshOffline')} className={`${actionClass} opacity-40 cursor-not-allowed hover:border-slate-200 hover:text-slate-700`}>
                    <Terminal className="w-4 h-4 shrink-0" />
                    {t('sshConnect')}
                  </span>
                ) : (
                  <a href={`ssh://${device.ip}`} className={actionClass}>
                    <Terminal className="w-4 h-4 shrink-0" />
                    {t('sshConnect')}
                  </a>
                )}
                <button onClick={onPollNow} disabled={isPolling} className={`${actionClass} disabled:opacity-60`}>
                  <RefreshCw className={`w-4 h-4 shrink-0 ${isPolling ? 'animate-spin text-cyan-500' : ''}`} />
                  {t('pollNow')}
                </button>
                <button onClick={onTogglePolling} className={actionClass}>
                  {paused ? <PlayCircle className="w-4 h-4 shrink-0 text-amber-500" /> : <PauseCircle className="w-4 h-4 shrink-0" />}
                  {paused ? t('resumePolling') : t('pausePolling')}
                </button>
                <button onClick={onEdit} className={actionClass}>
                  <Edit className="w-4 h-4 shrink-0" />
                  {t('detailEdit')}
                </button>
                <button onClick={onBackup} className={actionClass}>
                  <HardDrive className="w-4 h-4 shrink-0" />
                  {t('quickSnapshot')}
                </button>
              </div>

              {isAdmin && (
                <button
                  onClick={onDelete}
                  className="mt-4 w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg border border-rose-200 dark:border-rose-900 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                  {t('deleteDeviceMenu')}
                </button>
              )}
            </section>
          )}
        </div>
      </aside>
    </div>
  );
};
