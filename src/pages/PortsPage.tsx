import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useLanguage } from '../context/LanguageContext';
import { useNetworkData } from '../context/NetworkDataContext';
import { useAuth } from '../context/AuthContext';
import {
  Network,
  Activity,
  Layers,
  Zap,
  ArrowUpDown,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  X,
  Power,
  Server,
} from 'lucide-react';
import { PortInfo } from '../types';
import { SwitchFaceplate } from '../components/ports/SwitchFaceplate';

export const PortsPage: React.FC = () => {
  const { t } = useLanguage();
  const { devices, portsByDevice, vlans, togglePortState, setPortVlan, setPortMonitored, setPortManualFault } =
    useNetworkData();
  // Note typed while marking a port broken by hand; null = not marking (ทก. 2.10.1.5)
  const [faultDraft, setFaultDraft] = useState<string | null>(null);
  const [isSavingFault, setIsSavingFault] = useState(false);
  // VLAN picked in the port panel, applied with an SNMP SET (ทก. 2.3.8.4)
  const [vlanDraft, setVlanDraft] = useState<number | null>(null);
  const [isSettingVlan, setIsSettingVlan] = useState(false);
  const [portActionOk, setPortActionOk] = useState<string | null>(null);
  // A shut/no-shut is a real SNMP write that the device can refuse
  const [portActionError, setPortActionError] = useState<string | null>(null);
  const [isTogglingPort, setIsTogglingPort] = useState(false);
  const { isAdmin, isEngineer, isViewer } = useAuth();

  const switchDevices = devices.filter(d => d.type.includes('Switch'));
  // ?device=<id> preselects a switch (e.g. when arriving from the Topology map)
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedDeviceId = searchParams.get('device');
  // Empty until the device list arrives from the collector; the effect below fills it in
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(requestedDeviceId ?? '');
  const [selectedPort, setSelectedPort] = useState<PortInfo | null>(null);

  // A port takes a VLAN number; the same number can be a row on several buildings'
  // switches, so list each number once and prefer the name this switch routes it by
  const vlanChoices = [...vlans]
    .sort((a, b) => Number(b.deviceId === selectedDeviceId) - Number(a.deviceId === selectedDeviceId))
    .filter((v, i, all) => all.findIndex(o => o.vlanId === v.vlanId) === i)
    .sort((a, b) => a.vlanId - b.vlanId);

  /**
   * Pick which switch to show.
   *
   * Devices load asynchronously, so on the first render `switchDevices` is still
   * empty and nothing can be selected yet. This has to re-run when the list
   * arrives, otherwise the port grid stays blank forever.
   */
  useEffect(() => {
    if (requestedDeviceId && switchDevices.some(d => d.id === requestedDeviceId)) {
      setSelectedDeviceId(requestedDeviceId);
      return;
    }
    // Fall back to the first switch whenever the current selection is not one
    if (switchDevices.length > 0 && !switchDevices.some(d => d.id === selectedDeviceId)) {
      setSelectedDeviceId(switchDevices[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedDeviceId, devices]);

  // A different port starts with no pending VLAN change and no stale messages
  useEffect(() => {
    setVlanDraft(null);
    setFaultDraft(null);
    setPortActionError(null);
    setPortActionOk(null);
  }, [selectedPort?.id, selectedDeviceId]);

  // Keep the open panel in step with the server copy (polls, and who/when of a broken mark)
  useEffect(() => {
    setSelectedPort(prev => (prev ? portsByDevice[selectedDeviceId]?.find(p => p.id === prev.id) ?? prev : prev));
  }, [portsByDevice, selectedDeviceId]);

  const saveManualFault = async (manualFault: boolean, note?: string) => {
    if (!selectedPort) return;
    setPortActionError(null);
    setPortActionOk(null);
    setIsSavingFault(true);
    const res = await setPortManualFault(selectedDeviceId, selectedPort.id, manualFault, note?.trim() || undefined);
    setIsSavingFault(false);
    if (!res.success) {
      setPortActionError(res.error ?? t('portChangeFailed'));
      return;
    }
    setFaultDraft(null);
    setPortActionOk(`${selectedPort.name}: ${manualFault ? t('portManualFaultMarked') : t('portManualFaultCleared')}`);
  };

  // A SET to a switch that is not answering would only time out
  const canChangePorts =
    (isAdmin || isEngineer) && devices.find(d => d.id === selectedDeviceId)?.status !== 'offline';

  const applyVlan = async () => {
    if (!selectedPort || vlanDraft === null || vlanDraft === selectedPort.vlan) return;
    setPortActionError(null);
    setPortActionOk(null);
    setIsSettingVlan(true);
    const res = await setPortVlan(selectedDeviceId, selectedPort.id, vlanDraft);
    setIsSettingVlan(false);
    if (!res.success) {
      setPortActionError(res.error ?? t('portChangeFailed'));
      return;
    }
    const name = vlanChoices.find(v => v.vlanId === vlanDraft)?.name ?? `VLAN${vlanDraft}`;
    setSelectedPort(prev => (prev ? { ...prev, vlan: vlanDraft, vlanName: name } : prev));
    setPortActionOk(`${selectedPort.name} → VLAN ${vlanDraft} (${name})`);
    setVlanDraft(null);
  };

  const toggleMonitored = async () => {
    if (!selectedPort) return;
    const next = !selectedPort.monitored;
    const res = await setPortMonitored(selectedDeviceId, selectedPort.id, next);
    if (!res.success) setPortActionError(res.error ?? t('portChangeFailed'));
    else setSelectedPort(prev => (prev ? { ...prev, monitored: next } : prev));
  };

  const handleSelectDevice = (id: string) => {
    setSelectedDeviceId(id);
    setSelectedPort(null);
    setSearchParams({ device: id }, { replace: true });
  };

  const currentPorts = portsByDevice[selectedDeviceId] || [];
  const currentDevice = devices.find(d => d.id === selectedDeviceId);

  type PortState = 'up' | 'down' | 'warning' | 'error' | 'sfp';
  const getPortState = (port: PortInfo): PortState => {
    // Marked broken by hand counts as broken even though SNMP only sees "down"
    if (port.manualFault) return 'error';
    if (!port.adminUp || port.status === 'down') return 'down';
    if (port.status === 'error') return 'error';
    if (port.status === 'warning') return 'warning';
    if (port.portType !== 'RJ45') return 'sfp';
    return 'up';
  };

  const portCounts = currentPorts.reduce(
    (acc, p) => ({ ...acc, [getPortState(p)]: acc[getPortState(p)] + 1 }),
    { up: 0, down: 0, warning: 0, error: 0, sfp: 0 } as Record<PortState, number>
  );

  const getPortIndicatorColor = (port: PortInfo) => {
    if (port.manualFault) return 'bg-rose-500 shadow-xs shadow-rose-500';
    if (!port.adminUp || port.status === 'down') return 'bg-slate-400 dark:bg-slate-600';
    if (port.status === 'error') return 'bg-rose-500 shadow-xs shadow-rose-500';
    if (port.status === 'warning') return 'bg-amber-400 animate-pulse';
    if (port.portType !== 'RJ45') return 'bg-purple-400 shadow-xs shadow-purple-500';
    return 'bg-emerald-400 shadow-xs shadow-emerald-500';
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <Network className="w-6 h-6 text-cyan-500" />
            {t('switchPortMatrix')}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Visual physical RJ45 & SFP+ switch faceplate matrix with live telemetry diagnostics
          </p>
        </div>

        {/* Switch Hardware Selector */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500 dark:text-slate-400 font-medium whitespace-nowrap">
            {t('selectSwitch')}
          </span>
          <select
            value={selectedDeviceId}
            onChange={e => handleSelectDevice(e.target.value)}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 text-xs rounded-lg px-3 py-2 font-medium focus:outline-none focus:ring-1 focus:ring-cyan-500"
          >
            {switchDevices.map(sw => (
              <option key={sw.id} value={sw.id}>
                {sw.name} ({sw.ip} - {sw.model})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Switch Faceplate Container */}
      <div className="bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 rounded-2xl border border-slate-200 dark:border-slate-800 p-6 shadow-sm dark:shadow-2xl relative overflow-hidden">
        {/* Chassis Branding Header */}
        <div className="flex items-center justify-between pb-4 mb-6 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-3 h-3 rounded-full bg-emerald-500 shadow-md shadow-emerald-500/50 animate-pulse"></div>
            <div>
              <div className="text-sm font-bold tracking-wider uppercase font-mono text-slate-900 dark:text-white flex items-center gap-2">
                <span>{currentDevice?.vendor}</span>
                <span className="text-cyan-600 dark:text-cyan-400">{currentDevice?.model}</span>
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                Hostname: {currentDevice?.name} · IP: {currentDevice?.ip} · Ports: {currentPorts.length}
              </div>
            </div>
          </div>

          {/* Faceplate Port Status Legend */}
          <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
            {(
              [
                ['up', t('portUp'), 'bg-emerald-400 shadow-[0_0_6px_1px] shadow-emerald-400/70'],
                ['error', t('portError'), 'bg-rose-500 shadow-[0_0_6px_1px] shadow-rose-500/70'],
                ['down', t('portDown'), 'bg-slate-400 dark:bg-slate-600'],
                ['warning', t('portWarning'), 'bg-amber-400 shadow-[0_0_6px_1px] shadow-amber-400/70'],
                ['sfp', t('faceplateUplinkUp'), 'bg-sky-400 shadow-[0_0_6px_1px] shadow-sky-400/70'],
              ] as [PortState, string, string][]
            ).map(([state, label, swatch]) => (
              <div
                key={state}
                className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700"
              >
                <span className={`w-2.5 h-2.5 rounded-full ${swatch}`}></span>
                <span className="font-medium text-slate-700 dark:text-slate-200">{label}</span>
                <span className="font-mono font-bold text-slate-900 dark:text-white">{portCounts[state]}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Front of the switch: RJ45 blocks and fixed uplinks, LEDs from the polled state */}
        {currentPorts.length === 0 || !currentDevice ? (
          <div className="py-12 text-center text-slate-500 dark:text-slate-400 font-mono text-xs">
            {t('faceplateNoPorts')}
          </div>
        ) : (
          <SwitchFaceplate
            device={currentDevice}
            ports={currentPorts}
            selectedPortId={selectedPort?.id ?? null}
            onSelect={port => {
              setPortActionError(null);
              setSelectedPort(port);
            }}
          />
        )}

        <div className="mt-2 text-right text-[11px] text-slate-500 dark:text-slate-400">{t('faceplateHint')}</div>
      </div>

      {/* Port Detail Modal */}
      {selectedPort && (
        <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl">
            {/* Modal Title */}
            <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <div
                  className={`w-3 h-3 rounded-full ${getPortIndicatorColor(selectedPort)}`}
                ></div>
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-white font-mono">
                    Port {selectedPort.name}
                  </h3>
                  <span className="text-xs text-slate-400">
                    Switch: {currentDevice?.name} ({currentDevice?.ip})
                  </span>
                </div>
              </div>
              <button
                onClick={() => setSelectedPort(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Diagnostic Fields Grid */}
            <div className="space-y-3 text-xs">
              {selectedPort.manualFault && (
                <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">{t('portManualFaultTitle')}</div>
                    <div className="text-[11px] mt-0.5">{selectedPort.manualFaultNote || t('portManualFaultNoNote')}</div>
                    {(selectedPort.manualFaultBy || selectedPort.manualFaultAt) && (
                      <div className="text-[10px] mt-1 text-rose-500/80">
                        {t('portManualFaultBy')} {selectedPort.manualFaultBy ?? '-'} · {selectedPort.manualFaultAt ?? ''}
                      </div>
                    )}
                  </div>
                </div>
              )}
              {selectedPort.status === 'error' && selectedPort.fault && (
                <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">{t('portError')}</div>
                    <div className="text-[11px] mt-0.5">
                      {t(selectedPort.fault === 'crc' ? 'portFaultCrc' : 'portFaultErrdisable')}
                    </div>
                  </div>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50">
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px] mb-0.5">
                    {t('operationalStatus')}
                  </span>
                  <span
                    className={`font-semibold font-mono ${
                      selectedPort.status === 'up'
                        ? 'text-emerald-500'
                        : selectedPort.status === 'error'
                        ? 'text-rose-500'
                        : selectedPort.status === 'warning'
                        ? 'text-amber-500'
                        : 'text-slate-400'
                    }`}
                  >
                    {selectedPort.status.toUpperCase()} ({selectedPort.adminUp ? 'Admin Up' : 'Admin Down'})
                  </span>
                </div>

                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50">
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px] mb-0.5">
                    {t('negotiatedSpeed')}
                  </span>
                  <span className="font-semibold font-mono text-cyan-600 dark:text-cyan-400">
                    {selectedPort.speed} ({selectedPort.duplex})
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50">
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px] mb-0.5">
                    {t('vlanAssigned')}
                  </span>
                  {canChangePorts && vlans.length > 0 ? (
                    <div className="flex items-center gap-1">
                      <select
                        value={vlanDraft ?? selectedPort.vlan}
                        onChange={e => setVlanDraft(Number(e.target.value))}
                        disabled={isSettingVlan}
                        className="min-w-0 flex-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded px-1 py-0.5 font-mono text-[11px] text-slate-800 dark:text-slate-200"
                      >
                        {!vlanChoices.some(v => v.vlanId === selectedPort.vlan) && (
                          <option value={selectedPort.vlan}>
                            VLAN {selectedPort.vlan} ({selectedPort.vlanName})
                          </option>
                        )}
                        {vlanChoices.map(v => (
                          <option key={v.id} value={v.vlanId}>
                            VLAN {v.vlanId} ({v.name})
                          </option>
                        ))}
                      </select>
                      {vlanDraft !== null && vlanDraft !== selectedPort.vlan && (
                        <button
                          onClick={applyVlan}
                          disabled={isSettingVlan}
                          className="px-1.5 py-0.5 rounded bg-cyan-600 text-white text-[10px] font-semibold disabled:opacity-60"
                        >
                          {isSettingVlan ? '…' : t('applyVlan')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="font-semibold font-mono text-slate-800 dark:text-slate-200">
                      VLAN {selectedPort.vlan} ({selectedPort.vlanName})
                    </span>
                  )}
                </div>

                <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50">
                  <span className="text-slate-500 dark:text-slate-400 block text-[11px] mb-0.5">
                    {t('poeDraw')}
                  </span>
                  {/* What the switch says about PoE, never a bare "0 W" (ทก. 2.10.1.5) */}
                  {selectedPort.poeWatts > 0 ? (
                    <span className="font-semibold font-mono text-amber-500">{selectedPort.poeWatts} Watts</span>
                  ) : selectedPort.poeStatus === 'disabled' ? (
                    <span className="font-semibold text-slate-500 dark:text-slate-400">{t('poeOff')}</span>
                  ) : selectedPort.poeStatus === 'searching' ? (
                    <span className="font-semibold text-slate-600 dark:text-slate-300">
                      {t('poeIdle')}
                      <span className="block text-[10px] font-normal text-slate-400">{t('poeIdleHint')}</span>
                    </span>
                  ) : selectedPort.poeStatus === 'delivering' ? (
                    <span className="font-semibold text-amber-500">
                      {t('poeDelivering')}
                      <span className="block text-[10px] font-normal text-slate-400">{t('poeNoWatts')}</span>
                    </span>
                  ) : selectedPort.poeStatus === 'fault' ? (
                    <span className="font-semibold text-rose-500">{t('poeFault')}</span>
                  ) : (
                    <span className="font-semibold text-slate-400">{t('poeNotSupported')}</span>
                  )}
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50">
                <span className="text-slate-500 dark:text-slate-400 block text-[11px] mb-0.5">
                  {t('inOutRate')}
                </span>
                <div className="flex items-center justify-between font-mono text-slate-800 dark:text-slate-200 font-semibold">
                  <span className="text-cyan-500">RX: {selectedPort.inTrafficMbps} Mbps</span>
                  <span className="text-blue-500">TX: {selectedPort.outTrafficMbps} Mbps</span>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/50">
                <span className="text-slate-500 dark:text-slate-400 block text-[11px] mb-0.5">
                  {t('connectedMacHost')}
                </span>
                <div className="font-semibold text-slate-900 dark:text-white">
                  {selectedPort.neighborName ? (
                    <>
                      {selectedPort.neighborName}
                      {selectedPort.neighborPort && (
                        <span className="font-mono text-[11px] text-cyan-600 dark:text-cyan-400"> · {selectedPort.neighborPort}</span>
                      )}
                      <span className="ml-1.5 px-1 rounded bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 text-[9px] font-mono align-middle">
                        LLDP/CDP
                      </span>
                    </>
                  ) : (
                    selectedPort.connectedDevice || t('noNeighbor')
                  )}
                </div>
                {selectedPort.connectedMac && (
                  <span className="font-mono text-[11px] text-slate-400">{selectedPort.connectedMac}</span>
                )}
              </div>

              {selectedPort.errorDiscards > 0 && (
                <div className="p-2 rounded bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 text-rose-500 text-xs flex items-center gap-1.5 font-mono">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>{selectedPort.errorDiscards} Interface CRC/Discards Detected</span>
                </div>
              )}
            </div>

            {/* Down/Recovery alerts for this port (ทก. 2.3.11.1.1-2) */}
            {(isAdmin || isEngineer) && (
              <label className="mt-3 flex items-start gap-2 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(selectedPort.monitored || selectedPort.neighborName)}
                  disabled={Boolean(selectedPort.neighborName)}
                  onChange={toggleMonitored}
                  className="mt-0.5"
                />
                <span>
                  {t('portMonitored')}
                  <span className="block text-[10px] text-slate-400">
                    {selectedPort.neighborName ? t('portMonitoredAuto') : t('portMonitoredHint')}
                  </span>
                </span>
              </label>
            )}

            {/* Broken port marked by hand: damage SNMP cannot see (ทก. 2.10.1.5) */}
            {(isAdmin || isEngineer) && (
              <div className="mt-2">
                <label className="flex items-start gap-2 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(selectedPort.manualFault) || faultDraft !== null}
                    disabled={isSavingFault}
                    onChange={() => {
                      if (selectedPort.manualFault) void saveManualFault(false);
                      else setFaultDraft(prev => (prev === null ? '' : null));
                    }}
                    className="mt-0.5 accent-rose-600"
                  />
                  <span>
                    {t('portManualFault')}
                    <span className="block text-[10px] text-slate-400">{t('portManualFaultHint')}</span>
                  </span>
                </label>
                {faultDraft !== null && !selectedPort.manualFault && (
                  <div className="mt-2 ml-5 flex items-center gap-2">
                    <input
                      type="text"
                      value={faultDraft}
                      maxLength={200}
                      autoFocus
                      onChange={e => setFaultDraft(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') void saveManualFault(true, faultDraft);
                      }}
                      placeholder={t('portManualFaultNotePlaceholder')}
                      className="flex-1 min-w-0 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-rose-500"
                    />
                    <button
                      onClick={() => void saveManualFault(true, faultDraft)}
                      disabled={isSavingFault}
                      className="shrink-0 whitespace-nowrap px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-[11px] font-semibold"
                    >
                      {t('portManualFaultConfirm')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {portActionOk && (
              <div className="mt-3 p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-[11px] flex items-center gap-2">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-500" />
                <span>{portActionOk}</span>
              </div>
            )}

            {/* Why the last attempt was refused — a wrong/absent write community, usually */}
            {portActionError && (
              <div className="mt-4 p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-300 text-[11px] flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-rose-500" />
                <span className="leading-relaxed">{portActionError}</span>
              </div>
            )}

            {/* Admin Toggle State Action */}
            <div className="mt-5 pt-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
              {currentDevice?.status === 'offline' ? (
                <div className="text-center w-full text-rose-500 text-xs italic">
                  {currentDevice.name}: {t('portOfflineHint')}
                </div>
              ) : isAdmin || isEngineer ? (
                <button
                  disabled={isTogglingPort}
                  onClick={async () => {
                    setPortActionError(null);
                    setIsTogglingPort(true);
                    const res = await togglePortState(selectedDeviceId, selectedPort.id);
                    setIsTogglingPort(false);
                    if (!res.success) {
                      // The device refused, or no write credential is configured.
                      // Leave the displayed state alone: it still matches the hardware.
                      setPortActionError(res.error ?? t('portChangeFailed'));
                      return;
                    }
                    setSelectedPort(prev =>
                      prev
                        ? {
                            ...prev,
                            adminUp: !prev.adminUp,
                            status: !prev.adminUp ? 'up' : 'down',
                          }
                        : null
                    );
                  }}
                  className={`w-full py-2 px-3 rounded-lg font-semibold text-xs flex items-center justify-center gap-2 transition-all disabled:opacity-60 disabled:cursor-not-allowed ${
                    selectedPort.adminUp
                      ? 'bg-rose-600 hover:bg-rose-500 text-white'
                      : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  }`}
                >
                  <Power className="w-3.5 h-3.5" />
                  <span>
                    {isTogglingPort
                      ? t('applyingPortChange')
                      : selectedPort.adminUp
                        ? t('disablePort')
                        : t('enablePort')}
                  </span>
                </button>
              ) : (
                <div className="text-center w-full text-slate-400 text-xs italic">
                  {t('portReadOnlyHint')}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
