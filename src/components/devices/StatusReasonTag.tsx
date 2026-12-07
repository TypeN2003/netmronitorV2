import React from 'react';
import { useLanguage } from '../../context/LanguageContext';
import type { DeviceStatusReason, NetworkDevice } from '../../types';

/** i18n key per non-"ok" status reason (ทก. 2.4.2.2: status = ICMP ping + SNMP) */
const REASON_KEY: Record<Exclude<DeviceStatusReason, 'ok'>, string> = {
  thresholds: 'statusReasonThresholds',
  icmp_timeout: 'statusReasonIcmpTimeout',
  snmp_silent: 'statusReasonSnmpSilent',
  icmp_blocked: 'statusReasonIcmpBlocked',
};

const REASON_TONE: Record<Exclude<DeviceStatusReason, 'ok'>, string> = {
  thresholds: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900',
  icmp_timeout: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900',
  snmp_silent: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900',
  icmp_blocked: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
};

/** True when the last cycle read nothing over SNMP, so cpu / ram (sent as 0) mean "unknown", not 0%. */
export const snmpUnreadThisCycle = (device: NetworkDevice) =>
  device.status === 'offline' || device.statusReason === 'icmp_timeout' || device.statusReason === 'snmp_silent';

/**
 * Small tag explaining why a device has its status. Nothing for "ok" or an unknown reason,
 * and nothing while polling is paused (the reason would be stale).
 */
export const StatusReasonTag: React.FC<{ device: NetworkDevice; className?: string }> = ({ device, className }) => {
  const { t } = useLanguage();
  const reason = device.statusReason;
  if (!reason || reason === 'ok' || device.pollEnabled === false) return null;
  return (
    <span
      className={`inline-block px-1.5 py-0.5 rounded border text-[10px] font-medium leading-tight ${REASON_TONE[reason]} ${className ?? ''}`}
    >
      {t(REASON_KEY[reason])}
    </span>
  );
};
