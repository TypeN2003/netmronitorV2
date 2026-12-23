import React, { useState } from 'react';
import { Radar, X, Loader2, CheckCircle2, AlertTriangle, Plus } from 'lucide-react';
import { useLanguage } from '../../context/LanguageContext';
import { useNetworkData } from '../../context/NetworkDataContext';
import { api, ApiError, type DiscoveredDevice, type DiscoveryResult } from '../../services/api';
import type { DeviceType } from '../../types';

const DEVICE_TYPES: DeviceType[] = ['Router', 'Firewall', 'Core Switch', 'Server', 'Distribution Switch', 'Edge Switch'];

/** "TenGigabitEthernet1/1/1" -> "Te1/1/1" */
const shortPort = (name: string) =>
  name
    .replace(/^TenGig(abit)?E(thernet)?/i, 'Te')
    .replace(/^GigabitEthernet/i, 'Gi')
    .replace(/^FastEthernet/i, 'Fa');

/** One line per device it was seen from: "R4503 Te1/1/1, Te1/1/2 ↔ Te1/1/1, Te1/1/2 (EtherChannel ×2)" */
const seenVia = (device: DiscoveredDevice) => {
  const byFrom = new Map<string, DiscoveredDevice['links']>();
  for (const link of device.links) byFrom.set(link.fromName, [...(byFrom.get(link.fromName) ?? []), link]);
  return [...byFrom.entries()].map(([from, links]) => ({
    from,
    local: links.map(l => shortPort(l.localPort)).join(', '),
    remote: links.map(l => shortPort(l.remotePort)).join(', '),
    cables: links.length,
  }));
};

/**
 * Network discovery (LLDP/CDP): find devices that are not registered yet, then register the
 * ones the person ticks. SNMP reads only; adding goes through the normal device registration,
 * reusing the SNMP credentials of the device that found each one.
 */
export const DiscoveryModal: React.FC<{ onClose: () => void; onAdded: (count: number) => void }> = ({
  onClose,
  onAdded,
}) => {
  const { t } = useLanguage();
  const { refreshTelemetry, reload } = useNetworkData();
  const [maxDepth, setMaxDepth] = useState(3);
  const [phase, setPhase] = useState<'idle' | 'scanning' | 'done' | 'adding'>('idle');
  const [result, setResult] = useState<DiscoveryResult | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [types, setTypes] = useState<Record<string, DeviceType>>({});
  const [error, setError] = useState<string | null>(null);
  const [addErrors, setAddErrors] = useState<string[]>([]);

  const scan = async () => {
    setPhase('scanning');
    setError(null);
    setAddErrors([]);
    try {
      const found = await api.topology.discover({ maxDepth });
      setResult(found);
      // Everything that answered SNMP starts ticked
      setSelected(Object.fromEntries(found.devices.filter(d => d.status === 'reachable').map(d => [d.ip, true])));
      setTypes(Object.fromEntries(found.devices.map(d => [d.ip, d.suggestedType])));
      setPhase('done');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
      setPhase('idle');
    }
  };

  const picked = result?.devices.filter(d => d.status === 'reachable' && selected[d.ip]) ?? [];

  const addPicked = async () => {
    setPhase('adding');
    const failures: string[] = [];
    let added = 0;
    for (const device of picked) {
      try {
        await api.devices.create({
          name: device.name,
          ip: device.ip,
          type: types[device.ip] ?? device.suggestedType,
          vendor: device.vendor || undefined,
          model: device.model || undefined,
          copySnmpFromDeviceId: device.credentialsFromDeviceId,
          topology: { addNode: true, parentNodeId: null, linkType: 'fiber_10g' },
        });
        added++;
      } catch (e) {
        failures.push(`${device.name} (${device.ip}): ${e instanceof ApiError ? e.message : String(e)}`);
      }
    }
    // Poll everything once now that both ends are registered: that draws the cables
    // (EtherChannels included) from LLDP/CDP straight away
    if (added > 0) {
      await refreshTelemetry();
      await reload();
    }
    setAddErrors(failures);
    setPhase('done');
    if (added > 0) {
      onAdded(added);
      if (failures.length === 0) onClose();
    }
  };

  const statusBadge = (device: DiscoveredDevice) =>
    device.status === 'reachable' ? (
      <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 className="w-3.5 h-3.5" /> {t('discoverReachable')}
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400" title={device.error}>
        <AlertTriangle className="w-3.5 h-3.5" />
        {device.status === 'no_ip' ? t('discoverNoIp') : t('discoverUnreachable')}
      </span>
    );

  return (
    <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-5xl w-full p-6 shadow-2xl text-xs max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between pb-3 mb-3 border-b border-slate-200 dark:border-slate-800">
          <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Radar className="w-5 h-5 text-cyan-500" />
            {t('discoverTitle')}
          </h3>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-slate-500 dark:text-slate-400 mb-3">{t('discoverIntro')}</p>

        <div className="flex items-center gap-2 mb-3">
          <label className="text-slate-600 dark:text-slate-300 font-medium">{t('discoverDepth')}</label>
          <select
            value={maxDepth}
            onChange={e => setMaxDepth(Number(e.target.value))}
            disabled={phase === 'scanning' || phase === 'adding'}
            className="px-2 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700"
          >
            {[1, 2, 3, 4, 5].map(n => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <button
            onClick={scan}
            disabled={phase === 'scanning' || phase === 'adding'}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold disabled:opacity-50"
          >
            {phase === 'scanning' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Radar className="w-3.5 h-3.5" />}
            {phase === 'scanning' ? t('discoverScanning') : result ? t('discoverAgain') : t('discoverStart')}
          </button>
          {result && (
            <span className="text-slate-500">
              {t('discoverSummary')
                .replace('{scanned}', String(result.scanned))
                .replace('{found}', String(result.devices.length))}
            </span>
          )}
        </div>

        {error && <div className="mb-3 p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300">{error}</div>}

        {result && (
          <div className="overflow-auto border border-slate-200 dark:border-slate-800 rounded-lg flex-1">
            {result.devices.length === 0 ? (
              <div className="p-6 text-center text-slate-500">{t('discoverNothing')}</div>
            ) : (
              <table className="w-full">
                <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 text-left">
                  <tr>
                    <th className="p-2 w-8"></th>
                    <th className="p-2">{t('discoverColDevice')}</th>
                    <th className="p-2">{t('discoverColModel')}</th>
                    <th className="p-2">{t('discoverColType')}</th>
                    <th className="p-2">{t('discoverColVia')}</th>
                    <th className="p-2">{t('discoverColStatus')}</th>
                  </tr>
                </thead>
                <tbody>
                  {result.devices.map(device => {
                    const key = device.ip || `name:${device.name}`;
                    const canAdd = device.status === 'reachable';
                    return (
                      <tr key={key} className="border-t border-slate-100 dark:border-slate-800 align-top">
                        <td className="p-2">
                          <input
                            type="checkbox"
                            disabled={!canAdd || phase === 'adding'}
                            checked={canAdd && Boolean(selected[device.ip])}
                            onChange={e => setSelected(prev => ({ ...prev, [device.ip]: e.target.checked }))}
                          />
                        </td>
                        <td className="p-2">
                          <div className="font-semibold text-slate-900 dark:text-white">{device.name}</div>
                          <div className="font-mono text-cyan-700 dark:text-cyan-400">{device.ip || '-'}</div>
                          <div className="text-slate-400">
                            {t('discoverHops').replace('{n}', String(device.depth))}
                          </div>
                        </td>
                        <td className="p-2 text-slate-600 dark:text-slate-300">
                          {device.model || '-'}
                          {device.vendor && <div className="text-slate-400">{device.vendor}</div>}
                        </td>
                        <td className="p-2">
                          <select
                            value={types[device.ip] ?? device.suggestedType}
                            disabled={!canAdd || phase === 'adding'}
                            onChange={e => setTypes(prev => ({ ...prev, [device.ip]: e.target.value as DeviceType }))}
                            className="px-1.5 py-1 rounded bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700"
                          >
                            {DEVICE_TYPES.map(type => (
                              <option key={type} value={type}>
                                {type}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="p-2 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                          {seenVia(device).map(via => (
                            <div key={via.from}>
                              <span className="font-sans font-semibold">{via.from}</span> {via.local} ↔ {via.remote}
                              {via.cables > 1 && (
                                <span className="ml-1 px-1 rounded bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 font-sans">
                                  {via.cables} {t('discoveryCables')}
                                </span>
                              )}
                            </div>
                          ))}
                        </td>
                        <td className="p-2 whitespace-nowrap">{statusBadge(device)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}

        {addErrors.length > 0 && (
          <div className="mt-3 p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 space-y-0.5">
            {addErrors.map(line => (
              <div key={line}>{line}</div>
            ))}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-3 mt-3 border-t border-slate-200 dark:border-slate-800">
          <span className="text-slate-400">{t('discoverCredentialsNote')}</span>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-4 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
              {t('cancel')}
            </button>
            <button
              onClick={addPicked}
              disabled={picked.length === 0 || phase === 'adding' || phase === 'scanning'}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold disabled:opacity-50"
            >
              {phase === 'adding' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              {t('discoverAdd').replace('{n}', String(picked.length))}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
