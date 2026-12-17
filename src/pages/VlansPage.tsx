import React, { useMemo, useState } from 'react';
import { useLanguage } from '../context/LanguageContext';
import { useConfirmDelete } from '../components/common/ConfirmDeleteDialog';
import { useNetworkData } from '../context/NetworkDataContext';
import { useAuth } from '../context/AuthContext';
import {
  Layers,
  Plus,
  Search,
  X,
  Building2,
  ChevronDown,
  ChevronRight,
  DoorOpen,
  Pencil,
  Trash2,
  Wand2,
  Network,
  Wifi,
  MapPin,
  Loader2,
} from 'lucide-react';
import type { FloorPlan, VlanInfo, VlanPurpose, VlanRule } from '../types';
import type { VlanRuleInput } from '../services/api';

/**
 * VLANs read top-down: building -> floor -> room -> VLAN -> the switches and ports
 * (or APs) that carry it, instead of every VLAN of the faculty in one long table.
 *
 * Building and floor are the floor plans from the Access Points page. A VLAN gets its
 * place from a person (manual), from a placement rule built on the faculty's numbering
 * plan (rule), or stays unplaced with its purpose guessed from its name (auto).
 */

const PURPOSES: VlanPurpose[] = ['pc', 'server', 'ap', 'management', 'voice', 'other'];

const PURPOSE_STYLE: Record<VlanPurpose, string> = {
  pc: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
  server: 'bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300',
  ap: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  management: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  voice: 'bg-pink-100 text-pink-700 dark:bg-pink-900/40 dark:text-pink-300',
  other: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
};

const PURPOSE_KEY: Record<VlanPurpose, string> = {
  pc: 'purposePc',
  server: 'purposeServer',
  ap: 'purposeAp',
  management: 'purposeManagement',
  voice: 'purposeVoice',
  other: 'purposeOther',
};

const inputClass =
  'w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500';

const sumTraffic = (vlans: VlanInfo[]) => Math.round(vlans.reduce((s, v) => s + v.trafficRateMbps, 0) * 10) / 10;
const sumPorts = (vlans: VlanInfo[]) => vlans.reduce((s, v) => s + v.activePorts, 0);
/** VLAN number first; the same number on two buildings' switches sorts by switch name */
const byVlan = (a: VlanInfo, b: VlanInfo) => a.vlanId - b.vlanId || (a.deviceName ?? '').localeCompare(b.deviceName ?? '');

export const VlansPage: React.FC = () => {
  const { t } = useLanguage();
  const { confirmDelete, deleteDialog } = useConfirmDelete();
  const { vlans, floors, vlanRules, devices, portsByDevice, accessPoints, reapplyVlanRules, deleteVlanRule } =
    useNetworkData();
  const { isAdmin, isEngineer } = useAuth();
  const canEdit = isAdmin || isEngineer;

  const [search, setSearch] = useState('');
  const [purposeFilter, setPurposeFilter] = useState<VlanPurpose | 'all'>('all');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [openVlan, setOpenVlan] = useState<string | null>(null);
  const [vlanModal, setVlanModal] = useState<{ vlan?: VlanInfo } | null>(null);
  const [ruleModal, setRuleModal] = useState<{ rule?: VlanRule } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  const flash = (text: string) => {
    setNotice(text);
    setTimeout(() => setNotice(null), 3500);
  };

  const floorById = useMemo(() => new Map(floors.map(f => [f.id, f])), [floors]);
  const floorLabel = (id?: string) => {
    const f = id ? floorById.get(id) : undefined;
    return f ? `${f.building} / ${f.name}` : t('vlanUnplaced');
  };

  const filtered = vlans.filter(v => {
    if (purposeFilter !== 'all' && v.purpose !== purposeFilter) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    const f = v.floorId ? floorById.get(v.floorId) : undefined;
    return (
      String(v.vlanId).includes(q) ||
      v.name.toLowerCase().includes(q) ||
      (v.deviceName ?? '').toLowerCase().includes(q) ||
      v.subnet.includes(q) ||
      v.room.toLowerCase().includes(q) ||
      (f ? `${f.building} ${f.name}`.toLowerCase().includes(q) : false)
    );
  });

  // building -> floor -> room -> VLANs, in floor-plan order; unplaced VLANs last
  const tree = useMemo(() => {
    const placed = filtered.filter(v => v.floorId && floorById.has(v.floorId));
    const buildings = new Map<string, Map<string, { floor: FloorPlan; rooms: Map<string, VlanInfo[]> }>>();
    const orderedFloors = [...floors].sort(
      (a, b) => a.building.localeCompare(b.building) || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)
    );
    for (const floor of orderedFloors) {
      const here = placed.filter(v => v.floorId === floor.id);
      if (here.length === 0) continue;
      const rooms = new Map<string, VlanInfo[]>();
      for (const v of [...here].sort((a, b) => a.room.localeCompare(b.room) || byVlan(a, b))) {
        rooms.set(v.room, [...(rooms.get(v.room) ?? []), v]);
      }
      const floorsOfBuilding = buildings.get(floor.building) ?? new Map();
      floorsOfBuilding.set(floor.id, { floor, rooms });
      buildings.set(floor.building, floorsOfBuilding);
    }
    const unplaced = filtered.filter(v => !v.floorId || !floorById.has(v.floorId)).sort(byVlan);
    return { buildings: [...buildings.entries()], unplaced };
  }, [filtered, floors, floorById]);

  const purposeCounts = PURPOSES.map(p => ({ p, n: vlans.filter(v => v.purpose === p).length }));
  const placedCount = vlans.filter(v => v.floorId && floorById.has(v.floorId)).length;

  const toggle = (key: string) =>
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /**
   * Switch ports in this VLAN row, by device. The server decides which switches count
   * toward which gateway (memberDeviceIds); before its first rollup, fall back to the
   * gateway itself, or to every switch when the number exists only once.
   */
  const carriers = (v: VlanInfo) => {
    const single = vlans.filter(o => o.vlanId === v.vlanId).length === 1;
    const member = (id: string) =>
      v.memberDeviceIds.length > 0 ? v.memberDeviceIds.includes(id) : single || id === v.deviceId;
    return devices
      .filter(d => member(d.id))
      .map(d => ({ device: d, ports: (portsByDevice[d.id] ?? []).filter(p => p.vlan === v.vlanId) }))
      .filter(x => x.ports.length > 0);
  };

  const handleReapply = async () => {
    setApplying(true);
    const res = await reapplyVlanRules();
    setApplying(false);
    flash(res.success ? `${t('vlanRulesApplied')}: ${res.placed ?? 0}` : res.error ?? t('vlanSaveFailed'));
  };

  const vlanRow = (v: VlanInfo) => {
    const open = openVlan === v.id;
    const rule = v.ruleId ? vlanRules.find(r => r.id === v.ruleId) : undefined;
    return (
      <div key={v.id} className="border-t border-slate-100 dark:border-slate-800/70 first:border-t-0">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setOpenVlan(open ? null : v.id)}
          onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setOpenVlan(open ? null : v.id))}
          className={`grid grid-cols-[auto_1fr_auto] sm:grid-cols-[6rem_1fr_8rem_6rem_6rem_auto] items-center gap-3 px-4 py-2.5 text-xs cursor-pointer ${
            open ? 'bg-cyan-50/70 dark:bg-cyan-950/20' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
          }`}
        >
          <span className="flex items-center gap-1.5 font-mono font-bold text-cyan-600 dark:text-cyan-400">
            {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            VLAN {v.vlanId}
          </span>
          <span className="min-w-0">
            <span className="font-semibold text-slate-900 dark:text-white">{v.name}</span>
            {/* Which building's VLAN this is: the switch whose SVI routes it */}
            {v.deviceName && (
              <span
                title={t('vlanGatewayHint')}
                className="ml-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-[10px] font-mono text-slate-600 dark:text-slate-300"
              >
                <Network className="w-3 h-3" />
                {v.deviceName}
              </span>
            )}
            <span className={`ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold ${PURPOSE_STYLE[v.purpose]}`}>
              {t(PURPOSE_KEY[v.purpose])}
            </span>
            <span className="ml-1.5 text-[10px] text-slate-400" title={rule ? rule.name : undefined}>
              {v.assignedBy === 'manual'
                ? t('vlanByHand')
                : v.assignedBy === 'rule'
                  ? `${t('vlanByRule')}${rule ? `: ${rule.name}` : ''}`
                  : t('vlanByGuess')}
            </span>
          </span>
          <span className="hidden sm:block font-mono text-slate-500 dark:text-slate-400 truncate">{v.subnet || '—'}</span>
          <span className="hidden sm:block text-right font-mono tabular-nums text-slate-700 dark:text-slate-200">
            {v.activePorts} {t('vlanPortsShort')}
          </span>
          <span className="hidden sm:block text-right font-mono tabular-nums text-cyan-600 dark:text-cyan-400">
            {v.trafficRateMbps} Mbps
          </span>
          <span className="flex justify-end">
            {canEdit && (
              <button
                onClick={e => {
                  e.stopPropagation();
                  setVlanModal({ vlan: v });
                }}
                title={t('vlanEdit')}
                className="p-1.5 rounded text-slate-500 hover:text-cyan-600 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <Pencil className="w-3.5 h-3.5" />
              </button>
            )}
          </span>
        </div>

        {/* Devices carrying the VLAN: switch ports, and the APs on that floor for an AP VLAN */}
        {open && (
          <div className="px-4 pb-3 pl-10 text-xs space-y-1.5 bg-cyan-50/40 dark:bg-cyan-950/10">
            {v.description && <p className="text-[11px] text-slate-500 pt-1">{v.description}</p>}
            {(() => {
              const list = carriers(v);
              if (list.length === 0) return <p className="text-slate-400 pt-1">{t('vlanNoPorts')}</p>;
              return list.map(({ device, ports }) => (
                <div key={device.id} className="flex flex-wrap items-center gap-1.5 pt-1">
                  <Network className="w-3.5 h-3.5 text-slate-400" />
                  <span className="font-semibold text-slate-800 dark:text-slate-100">{device.name}</span>
                  <span className="text-slate-400 font-mono">{device.ip}</span>
                  <span className="text-slate-400">·</span>
                  {ports.slice(0, 16).map(p => (
                    <span
                      key={p.id}
                      title={`${p.name} · ${p.status}`}
                      className={`px-1.5 py-0.5 rounded font-mono text-[10px] ${
                        p.status === 'down' || !p.adminUp
                          ? 'bg-slate-100 text-slate-400 dark:bg-slate-800'
                          : p.status === 'error'
                            ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
                            : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                      }`}
                    >
                      {p.name.replace(/^GigabitEthernet/, 'Gi').replace(/^TenGigabitEthernet/, 'Te')}
                    </span>
                  ))}
                  {ports.length > 16 && <span className="text-slate-400">+{ports.length - 16}</span>}
                </div>
              ));
            })()}
            {v.purpose === 'ap' && v.floorId && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <Wifi className="w-3.5 h-3.5 text-slate-400" />
                <span className="text-slate-500">{t('vlanApsOnFloor')}:</span>
                {accessPoints.filter(a => a.floorId === v.floorId).length === 0 ? (
                  <span className="text-slate-400">—</span>
                ) : (
                  accessPoints
                    .filter(a => a.floorId === v.floorId)
                    .map(a => (
                      <span key={a.id} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[10px]">
                        <span className={`w-1.5 h-1.5 rounded-full ${a.status === 'online' ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                        {a.name}
                      </span>
                    ))
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const groupHeader = (
    key: string,
    icon: React.ReactNode,
    title: string,
    list: VlanInfo[],
    depth: 0 | 1 | 2
  ) => (
    <button
      onClick={() => toggle(key)}
      className={`w-full flex items-center gap-2 text-left px-4 py-2 ${
        depth === 0
          ? 'bg-slate-100 dark:bg-slate-800/70 text-sm font-semibold'
          : depth === 1
            ? 'bg-slate-50 dark:bg-slate-800/40 text-xs font-semibold pl-8'
            : 'text-xs font-medium pl-12 text-slate-600 dark:text-slate-300'
      } text-slate-800 dark:text-slate-100`}
    >
      {collapsed.has(key) ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      {icon}
      <span className="truncate">{title}</span>
      <span className="ml-auto flex items-center gap-3 text-[11px] font-mono font-normal text-slate-500 dark:text-slate-400">
        <span>{list.length} VLAN</span>
        <span className="hidden sm:inline">{sumPorts(list)} {t('vlanPortsShort')}</span>
        <span className="hidden sm:inline text-cyan-600 dark:text-cyan-400">{sumTraffic(list)} Mbps</span>
      </span>
    </button>
  );

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <Layers className="w-6 h-6 text-cyan-500" />
            {t('vlanAnalytics')}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{t('vlanHierarchySubtitle')}</p>
        </div>
        {canEdit && (
          <button
            onClick={() => setVlanModal({})}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white text-xs font-semibold"
          >
            {/* the label already starts with "+" */}
            {t('addVlan')}
          </button>
        )}
      </div>

      {notice && (
        <div className="p-2.5 rounded-lg bg-cyan-50 dark:bg-cyan-950/40 border border-cyan-200 dark:border-cyan-900 text-xs text-cyan-800 dark:text-cyan-200">
          {notice}
        </div>
      )}

      {/* Totals and the purpose filter */}
      <div className="bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center gap-3 text-xs">
        <div className="relative w-full lg:w-72">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder={t('vlanSearchPlaceholder')}
            className="w-full bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-lg pl-9 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-cyan-500"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            onClick={() => setPurposeFilter('all')}
            className={`px-2.5 py-1 rounded-md font-semibold ${
              purposeFilter === 'all' ? 'bg-cyan-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
            }`}
          >
            {t('vlanAllPurposes')} <span className="font-mono opacity-80">{vlans.length}</span>
          </button>
          {purposeCounts.map(({ p, n }) => (
            <button
              key={p}
              onClick={() => setPurposeFilter(purposeFilter === p ? 'all' : p)}
              className={`px-2.5 py-1 rounded-md font-semibold ${
                purposeFilter === p ? 'ring-2 ring-cyan-500 ' : ''
              }${PURPOSE_STYLE[p]}`}
            >
              {t(PURPOSE_KEY[p])} <span className="font-mono opacity-80">{n}</span>
            </button>
          ))}
        </div>
        <span className="lg:ml-auto text-slate-500 dark:text-slate-400">
          {t('vlanPlacedCount')}: <b className="font-mono">{placedCount}</b> / {vlans.length}
        </span>
      </div>

      {/* The hierarchy */}
      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
        {vlans.length === 0 ? (
          <p className="p-8 text-center text-xs text-slate-400">{t('vlanNoneYet')}</p>
        ) : filtered.length === 0 ? (
          <p className="p-8 text-center text-xs text-slate-400">{t('vlanNoMatch')}</p>
        ) : (
          <>
            {tree.buildings.map(([building, floorMap]) => {
              const buildingVlans = [...floorMap.values()].flatMap(f => [...f.rooms.values()].flat());
              const bKey = `b:${building}`;
              return (
                <div key={building} className="border-b border-slate-200 dark:border-slate-800 last:border-b-0">
                  {groupHeader(bKey, <Building2 className="w-4 h-4 text-cyan-500" />, building, buildingVlans, 0)}
                  {!collapsed.has(bKey) &&
                    [...floorMap.values()].map(({ floor, rooms }) => {
                      const floorVlans = [...rooms.values()].flat();
                      const fKey = `f:${floor.id}`;
                      return (
                        <div key={floor.id}>
                          {groupHeader(fKey, <Layers className="w-3.5 h-3.5 text-violet-500" />, floor.name, floorVlans, 1)}
                          {!collapsed.has(fKey) &&
                            [...rooms.entries()].map(([room, list]) => {
                              const rKey = `r:${floor.id}:${room}`;
                              return (
                                <div key={rKey}>
                                  {groupHeader(
                                    rKey,
                                    <DoorOpen className="w-3.5 h-3.5 text-amber-500" />,
                                    room || t('vlanNoRoom'),
                                    list,
                                    2
                                  )}
                                  {!collapsed.has(rKey) && <div className="ml-12 mr-2 mb-2 rounded-lg border border-slate-100 dark:border-slate-800">{list.map(vlanRow)}</div>}
                                </div>
                              );
                            })}
                        </div>
                      );
                    })}
                </div>
              );
            })}

            {tree.unplaced.length > 0 && (
              <div>
                {groupHeader('unplaced', <MapPin className="w-4 h-4 text-slate-400" />, t('vlanUnplaced'), tree.unplaced, 0)}
                {!collapsed.has('unplaced') && (
                  <>
                    <p className="px-4 pt-2 text-[11px] text-slate-500 dark:text-slate-400">{t('vlanUnplacedHint')}</p>
                    <div className="mx-2 mb-2 mt-1 rounded-lg border border-slate-100 dark:border-slate-800">{tree.unplaced.map(vlanRow)}</div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Placement rules */}
      {canEdit && (
        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Wand2 className="w-4 h-4 text-cyan-500" />
                {t('vlanRulesTitle')}
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{t('vlanRulesHint')}</p>
            </div>
            <div className="flex gap-2">
              <button
                onClick={handleReapply}
                disabled={applying || vlanRules.length === 0}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 disabled:opacity-50"
              >
                {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {t('vlanRulesApply')}
              </button>
              <button
                onClick={() => setRuleModal({})}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold"
              >
                <Plus className="w-3.5 h-3.5" />
                {t('vlanRuleAdd')}
              </button>
            </div>
          </div>
          {vlanRules.length === 0 ? (
            <p className="text-xs text-slate-400 py-2">{t('vlanRulesEmpty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr className="text-left">
                    <th className="py-2 pr-3">#</th>
                    <th className="py-2 pr-3">{t('vlanRuleName')}</th>
                    <th className="py-2 pr-3">{t('vlanRuleWhen')}</th>
                    <th className="py-2 pr-3">{t('vlanRuleThen')}</th>
                    <th className="py-2 pr-3 text-right">{t('vlanRuleMatched')}</th>
                    <th className="py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {vlanRules.map(rule => {
                    const when = [
                      rule.vlanFrom != null || rule.vlanTo != null ? `VLAN ${rule.vlanFrom ?? 1}–${rule.vlanTo ?? 4094}` : '',
                      rule.subnetPrefix ? `subnet ${rule.subnetPrefix}*` : '',
                      rule.nameContains ? `${t('vlanName')} ∋ "${rule.nameContains}"` : '',
                      rule.gatewayDeviceId
                        ? `${t('vlanGatewaySwitch')}: ${devices.find(d => d.id === rule.gatewayDeviceId)?.name ?? '?'}`
                        : '',
                    ].filter(Boolean);
                    return (
                      <tr key={rule.id}>
                        <td className="py-2 pr-3 font-mono text-slate-400">{rule.sortOrder}</td>
                        <td className="py-2 pr-3 font-semibold text-slate-800 dark:text-slate-100">{rule.name}</td>
                        <td className="py-2 pr-3 font-mono text-slate-600 dark:text-slate-300">{when.join(' · ')}</td>
                        <td className="py-2 pr-3 text-slate-600 dark:text-slate-300">
                          {[rule.floorId ? floorLabel(rule.floorId) : '', rule.room, rule.purpose ? t(PURPOSE_KEY[rule.purpose]) : '']
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </td>
                        <td className="py-2 pr-3 text-right font-mono">{vlans.filter(v => v.ruleId === rule.id).length}</td>
                        <td className="py-2 text-right whitespace-nowrap">
                          <button onClick={() => setRuleModal({ rule })} title={t('vlanRuleEdit')} className="p-1.5 rounded text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800">
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={async () => {
                              const ok = await confirmDelete({
                                title: t('deleteVlanRuleTitle'),
                                message: t('deleteVlanRuleBody'),
                                details: [{ label: t('delLabelName'), value: rule.name }],
                              });
                              if (!ok) return;
                              const res = await deleteVlanRule(rule.id);
                              if (!res.success) flash(res.error ?? t('vlanSaveFailed'));
                            }}
                            title={t('vlanRuleDelete')}
                            className="p-1.5 rounded text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {floors.length === 0 && <p className="text-[11px] text-amber-600 dark:text-amber-400">{t('vlanNeedFloors')}</p>}
        </div>
      )}

      {vlanModal && <VlanModal vlan={vlanModal.vlan} floors={floors} existing={vlans} onClose={() => setVlanModal(null)} />}
      {ruleModal && (
        <RuleModal
          rule={ruleModal.rule}
          floors={floors}
          onClose={() => setRuleModal(null)}
          onSaved={placed => flash(`${t('vlanRuleSaved')} · ${t('vlanRulesApplied')}: ${placed}`)}
        />
      )}
    </div>
  );
};

// ---------------------------------------------------------------- shared form bits

const FloorSelect: React.FC<{ floors: FloorPlan[]; value: string; onChange: (v: string) => void; disabled?: boolean }> = ({
  floors,
  value,
  onChange,
  disabled,
}) => {
  const { t } = useLanguage();
  return (
    <select value={value} onChange={e => onChange(e.target.value)} disabled={disabled} className={inputClass}>
      <option value="">{t('vlanNoFloor')}</option>
      {[...floors]
        .sort((a, b) => a.building.localeCompare(b.building) || a.sortOrder - b.sortOrder)
        .map(f => (
          <option key={f.id} value={f.id}>
            {f.building} / {f.name}
          </option>
        ))}
    </select>
  );
};

const Field: React.FC<{ label: string; children: React.ReactNode; className?: string }> = ({ label, children, className }) => (
  <label className={`block ${className ?? ''}`}>
    <span className="block mb-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">{label}</span>
    {children}
  </label>
);

const Modal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4" onClick={onClose}>
    <div onClick={e => e.stopPropagation()} className="w-full max-w-lg max-h-[90vh] overflow-y-auto bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl p-5">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-bold text-slate-900 dark:text-white">{title}</h3>
        <button onClick={onClose} className="text-slate-400 hover:text-slate-600">
          <X className="w-4 h-4" />
        </button>
      </div>
      {children}
    </div>
  </div>
);

// ---------------------------------------------------------------- add / edit VLAN

/** Every device can be picked as a gateway; the ones that route VLANs (L3 switches, routers) are what make sense */
const GatewaySelect: React.FC<{ value: string; onChange: (v: string) => void; disabled?: boolean; emptyLabel: string }> = ({
  value,
  onChange,
  disabled,
  emptyLabel,
}) => {
  const { devices } = useNetworkData();
  return (
    <select value={value} onChange={e => onChange(e.target.value)} disabled={disabled} className={inputClass}>
      <option value="">{emptyLabel}</option>
      {[...devices]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(d => (
          <option key={d.id} value={d.id}>
            {d.name} ({d.ip})
          </option>
        ))}
    </select>
  );
};

const VlanModal: React.FC<{ vlan?: VlanInfo; floors: FloorPlan[]; existing: VlanInfo[]; onClose: () => void }> = ({
  vlan,
  floors,
  existing,
  onClose,
}) => {
  const { t } = useLanguage();
  const { addVlan, updateVlan } = useNetworkData();
  const [form, setForm] = useState({
    id: vlan ? String(vlan.vlanId) : '',
    deviceId: vlan?.deviceId ?? '',
    name: vlan?.name ?? '',
    subnet: vlan?.subnet ?? '',
    gateway: vlan?.gateway ?? '',
    description: vlan?.description ?? '',
    floorId: vlan?.floorId ?? '',
    room: vlan?.room ?? '',
    purpose: (vlan?.purpose ?? 'pc') as VlanPurpose,
  });
  // Rules place it unless a person takes over
  const [useRules, setUseRules] = useState(vlan ? vlan.assignedBy !== 'manual' : true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm(prev => ({ ...prev, [k]: v }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const placement = useRules ? {} : { floorId: form.floorId || null, room: form.room.trim(), purpose: form.purpose };
    let res;
    if (vlan) {
      setSaving(true);
      res = await updateVlan(vlan.id, {
        name: form.name.trim(),
        subnet: form.subnet.trim(),
        gateway: form.gateway.trim(),
        description: form.description.trim(),
        ...(useRules ? { useRules: vlan.assignedBy === 'manual' } : placement),
      });
    } else {
      const id = Number(form.id);
      if (!Number.isInteger(id) || id < 1 || id > 4094) return setError(t('vlanIdRange'));
      if (existing.some(v => v.vlanId === id && (v.deviceId ?? '') === form.deviceId)) {
        return setError(`${t('vlanExists')} (${id})`);
      }
      setSaving(true);
      res = await addVlan({
        vlanId: id,
        deviceId: form.deviceId || null,
        name: form.name.trim(),
        subnet: form.subnet.trim() || undefined,
        gateway: form.gateway.trim() || undefined,
        description: form.description.trim() || undefined,
        ...placement,
      });
    }
    setSaving(false);
    if (res.success) onClose();
    else setError(res.error ?? t('vlanSaveFailed'));
  };

  return (
    <Modal title={vlan ? `${t('vlanEdit')} · VLAN ${vlan.vlanId}` : t('addVlan')} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3 text-xs">
        <div className="grid grid-cols-3 gap-3">
          <Field label={t('vlanId')}>
            <input required disabled={Boolean(vlan)} value={form.id} onChange={e => set('id', e.target.value)} placeholder="1-4094" className={`${inputClass} font-mono`} />
          </Field>
          <Field label={t('vlanName')} className="col-span-2">
            <input required value={form.name} onChange={e => set('name', e.target.value)} className={inputClass} />
          </Field>
          <Field label={t('subnet')}>
            <input value={form.subnet} onChange={e => set('subnet', e.target.value)} placeholder="10.x.x.0/24" className={`${inputClass} font-mono`} />
          </Field>
          <Field label={t('gateway')}>
            <input value={form.gateway} onChange={e => set('gateway', e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
          <Field label={t('vlanDescription')}>
            <input value={form.description} onChange={e => set('description', e.target.value)} className={inputClass} />
          </Field>
          <Field label={t('vlanGatewaySwitch')} className="col-span-3">
            {/* Fixed once created: discovery owns it (the switch with the SVI) */}
            <GatewaySelect value={form.deviceId} onChange={v => set('deviceId', v)} disabled={Boolean(vlan)} emptyLabel={t('vlanNoGateway')} />
          </Field>
        </div>
        <p className="text-[11px] text-slate-400">{t('vlanGatewayHint')}</p>

        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" checked={useRules} onChange={e => setUseRules(e.target.checked)} className="mt-0.5" />
            <span>
              <span className="font-medium text-slate-800 dark:text-slate-100">{t('vlanUseRules')}</span>
              <span className="block text-[11px] text-slate-400">{t('vlanUseRulesHint')}</span>
            </span>
          </label>
          <div className={`grid grid-cols-2 gap-3 ${useRules ? 'opacity-50' : ''}`}>
            <Field label={t('vlanFloor')} className="col-span-2">
              <FloorSelect floors={floors} value={form.floorId} onChange={v => set('floorId', v)} disabled={useRules} />
            </Field>
            <Field label={t('vlanRoom')}>
              <input value={form.room} disabled={useRules} onChange={e => set('room', e.target.value)} placeholder={t('vlanRoomPlaceholder')} className={inputClass} />
            </Field>
            <Field label={t('vlanPurpose')}>
              <select value={form.purpose} disabled={useRules} onChange={e => set('purpose', e.target.value as VlanPurpose)} className={inputClass}>
                {PURPOSES.map(p => (
                  <option key={p} value={p}>
                    {t(PURPOSE_KEY[p])}
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </div>

        {error && <p className="p-2 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300">{error}</p>}
        <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
            {t('cancel')}
          </button>
          <button type="submit" disabled={saving} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold disabled:opacity-60">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  );
};

// ---------------------------------------------------------------- add / edit rule

const RuleModal: React.FC<{ rule?: VlanRule; floors: FloorPlan[]; onClose: () => void; onSaved: (placed: number) => void }> = ({
  rule,
  floors,
  onClose,
  onSaved,
}) => {
  const { t } = useLanguage();
  const { saveVlanRule } = useNetworkData();
  const [form, setForm] = useState({
    name: rule?.name ?? '',
    sortOrder: String(rule?.sortOrder ?? 0),
    vlanFrom: rule?.vlanFrom != null ? String(rule.vlanFrom) : '',
    vlanTo: rule?.vlanTo != null ? String(rule.vlanTo) : '',
    subnetPrefix: rule?.subnetPrefix ?? '',
    nameContains: rule?.nameContains ?? '',
    gatewayDeviceId: rule?.gatewayDeviceId ?? '',
    floorId: rule?.floorId ?? '',
    room: rule?.room ?? '',
    purpose: (rule?.purpose ?? '') as VlanPurpose | '',
  });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm(prev => ({ ...prev, [k]: v }));
  const num = (v: string) => (v.trim() === '' ? null : Number(v));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const input: VlanRuleInput = {
      name: form.name.trim(),
      sortOrder: Number(form.sortOrder) || 0,
      vlanFrom: num(form.vlanFrom),
      vlanTo: num(form.vlanTo),
      subnetPrefix: form.subnetPrefix.trim(),
      nameContains: form.nameContains.trim(),
      gatewayDeviceId: form.gatewayDeviceId || null,
      floorId: form.floorId || null,
      room: form.room.trim(),
      purpose: form.purpose,
    };
    setSaving(true);
    const res = await saveVlanRule(input, rule?.id);
    setSaving(false);
    if (!res.success) return setError(res.error ?? t('vlanSaveFailed'));
    onSaved(res.placed ?? 0);
    onClose();
  };

  return (
    <Modal title={rule ? t('vlanRuleEdit') : t('vlanRuleAdd')} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3 text-xs">
        <div className="grid grid-cols-3 gap-3">
          <Field label={t('vlanRuleName')} className="col-span-2">
            <input required value={form.name} onChange={e => set('name', e.target.value)} placeholder={t('vlanRuleNamePlaceholder')} className={inputClass} />
          </Field>
          <Field label={t('vlanRuleOrder')}>
            <input type="number" min={0} value={form.sortOrder} onChange={e => set('sortOrder', e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
        </div>

        <p className="font-semibold text-slate-700 dark:text-slate-200 pt-1">{t('vlanRuleWhen')}</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('vlanRuleFrom')}>
            <input type="number" min={1} max={4094} value={form.vlanFrom} onChange={e => set('vlanFrom', e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
          <Field label={t('vlanRuleTo')}>
            <input type="number" min={1} max={4094} value={form.vlanTo} onChange={e => set('vlanTo', e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
          <Field label={t('vlanRuleSubnet')}>
            <input value={form.subnetPrefix} onChange={e => set('subnetPrefix', e.target.value)} placeholder="10.78.1." className={`${inputClass} font-mono`} />
          </Field>
          <Field label={t('vlanRuleNameContains')}>
            <input value={form.nameContains} onChange={e => set('nameContains', e.target.value)} placeholder="LAB" className={inputClass} />
          </Field>
          <Field label={t('vlanGatewaySwitch')} className="col-span-2">
            <GatewaySelect value={form.gatewayDeviceId} onChange={v => set('gatewayDeviceId', v)} emptyLabel={t('vlanRuleAnyGateway')} />
          </Field>
        </div>
        <p className="text-[11px] text-slate-400">{t('vlanRuleWhenHint')}</p>

        <p className="font-semibold text-slate-700 dark:text-slate-200 pt-1">{t('vlanRuleThen')}</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('vlanFloor')} className="col-span-2">
            <FloorSelect floors={floors} value={form.floorId} onChange={v => set('floorId', v)} />
          </Field>
          <Field label={t('vlanRoom')}>
            <input value={form.room} onChange={e => set('room', e.target.value)} placeholder={t('vlanRoomPlaceholder')} className={inputClass} />
          </Field>
          <Field label={t('vlanPurpose')}>
            <select value={form.purpose} onChange={e => set('purpose', e.target.value as VlanPurpose | '')} className={inputClass}>
              <option value="">{t('vlanPurposeGuess')}</option>
              {PURPOSES.map(p => (
                <option key={p} value={p}>
                  {t(PURPOSE_KEY[p])}
                </option>
              ))}
            </select>
          </Field>
        </div>

        {error && <p className="p-2 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300">{error}</p>}
        <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold">
            {t('cancel')}
          </button>
          <button type="submit" disabled={saving} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold disabled:opacity-60">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  );
};
