import React from 'react';
import { useLanguage } from '../../context/LanguageContext';
import type { NetworkDevice, PortInfo } from '../../types';

/**
 * The Ports page drawn like the front of a real switch: a grey chassis, copper RJ45
 * jacks in blocks of six (odd numbers on top, even underneath), two LEDs per jack and
 * the SFP uplinks in their own "Fixed uplinks" group.
 *
 * Nothing here is decoration for its own sake: every LED is driven by the polled state.
 *   LINK (left)  green = up, amber = minor errors, red = faulty (CRC / err-disabled), off = down
 *   ACT  (right) green, blinking = traffic seen in the last poll, off = idle
 * A port a person marked broken (damage SNMP cannot see) gets a red overlay and number.
 */

interface SwitchFaceplateProps {
  device: NetworkDevice;
  ports: PortInfo[];
  selectedPortId: number | null;
  onSelect: (port: PortInfo) => void;
}

const BLOCK = 6;
/** A copper group needs this many jacks (and half the largest group's) to be drawn as its own module. */
const MODULE_MIN_PORTS = 8;
/** Blocks per row inside a module of a multi-module chassis: 4 x 6 = 24 jacks, so 1-24 sits over 25-48. */
const BLOCKS_PER_ROW = 4;

/** "GigabitEthernet1/0/7" -> "Gi", the letters printed in front of the numbers. */
const shortKind = (name: string): string => /^([A-Za-z-]+?)\s*\d/.exec(name.trim())?.[1].slice(0, 2) ?? '';

/** The number printed above a jack: the last number of the interface name (Gi1/0/7 -> 7). */
const jackNumber = (port: PortInfo): string => /(\d+)\s*$/.exec(port.name)?.[1] ?? String(port.id);

/**
 * Splits an interface name into its kind, module path and jack number:
 * GigabitEthernet1/0/7 -> { kind: 'gi', bank: '1/0', jack: 7 }.
 * The jack number alone is not unique on a modular switch (Gi1/0/2 and Gi1/1/2 are
 * both "2"), so ports are grouped by kind + bank before they are placed.
 */
const parseName = (port: PortInfo): { kind: string; bank: string; jack: number } | null => {
  const m = /^([A-Za-z-]+?)\s*(\d+(?:\/\d+)*)$/.exec(port.name.trim());
  if (!m) return null;
  const parts = m[2].split('/').map(Number);
  return { kind: m[1].slice(0, 2).toLowerCase(), bank: parts.slice(0, -1).join('/'), jack: parts[parts.length - 1] };
};

/** GigabitEthernet1/1/1 -> Gi1/1/1, for labels under cages and side jacks. */
const shortName = (name: string): string => {
  const m = /^([A-Za-z-]+?)\s*(\d+(?:\/\d+)*)$/.exec(name.trim());
  return m ? `${m[1].slice(0, 2)}${m[2]}` : name;
};

const linked = (port: PortInfo) => port.adminUp && port.status !== 'down';
const SPEED_RANK: Record<PortInfo['portType'], number> = { RJ45: 0, SFP: 1, 'SFP+': 2, QSFP: 3 };

/** One line card (or stack member) of copper jacks: Gi1/0/1-48 is one module, Gi2/0/1-48 the next. */
interface Module {
  /** "Gi1/0": kind and bank, the part of the name every jack in it shares */
  prefix: string;
  /** The jacks, each with its 1-based position in the module's grid. */
  front: Array<{ port: PortInfo; pos: number }>;
}

interface Layout {
  /** Copper modules in chassis order; a fixed switch has exactly one. */
  modules: Module[];
  /** SFP cages, one per physical cage. */
  cages: PortInfo[];
  /** Copper ports outside the main grid: MGMT, a second stack member, dual-purpose uplinks. */
  extraCopper: PortInfo[];
  /** Interfaces that share a cage with a shown one (Gi1/1/1 and Te1/1/1), by shown port id. */
  aliases: Map<number, string[]>;
}

/**
 * Decides where every port goes. Nothing is ever dropped: a port that does not fit the
 * main grid ends up in one of the side modules.
 */
export const layoutPorts = (ports: PortInfo[]): Layout => {
  const groups = new Map<string, Array<{ port: PortInfo; jack: number }>>();
  const extraCopper: PortInfo[] = [];
  for (const port of ports) {
    if (port.portType !== 'RJ45') continue;
    const parsed = parseName(port);
    if (!parsed) {
      extraCopper.push(port);
      continue;
    }
    const key = `${parsed.kind}|${parsed.bank}`;
    groups.set(key, [...(groups.get(key) ?? []), { port, jack: parsed.jack }]);
  }

  // The largest copper group is the front panel (Gi1/0/1-24, Fa0/1-48, Gi0/0-2). On a chassis or a
  // stack every line card / member is one group of its own (Gi1/0/1-48, Gi2/0/1-48): each of those
  // big enough to be a card of jacks becomes a module, the rest (MGMT, Gi0/0) stay in "other ports".
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const largest = sorted[0]?.[1].length ?? 0;
  const isModule = (g: Array<{ port: PortInfo; jack: number }>) => g.length >= MODULE_MIN_PORTS && g.length * 2 >= largest;
  const chosen = sorted.filter(([, g], i) => i === 0 || isModule(g));
  const chosenKeys = new Set(chosen.map(([key]) => key));
  sorted.filter(([key]) => !chosenKeys.has(key)).forEach(([, g]) => extraCopper.push(...g.map(e => e.port)));
  // Chassis order: by bank, so slot 1 comes before slot 2 whatever their size
  chosen.sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));

  const modules: Module[] = chosen.map(([key, group]) => {
    const minJack = Math.min(...group.map(e => e.jack));
    const taken = new Set<number>();
    const front: Module['front'] = [];
    for (const { port, jack } of [...group].sort((a, b) => a.jack - b.jack)) {
      const pos = jack - minJack + 1;
      if (taken.has(pos)) extraCopper.push(port);
      else {
        taken.add(pos);
        front.push({ port, pos });
      }
    }
    const [kind, bank] = key.split('|');
    const prefix = bank ? `${shortKind(group[0].port.name)}${bank}` : shortKind(group[0].port.name) || kind;
    return { prefix, front };
  });

  // Cages: IOS lists one cage as several interfaces (Gi1/1/1 and Te1/1/1 on a 3850).
  // Show one per bank/jack, the one carrying the link first, else the faster one.
  const byCage = new Map<string, PortInfo[]>();
  ports
    .filter(p => p.portType !== 'RJ45')
    .forEach(p => {
      const parsed = parseName(p);
      const key = parsed ? `${parsed.bank}/${parsed.jack}` : `id:${p.id}`;
      byCage.set(key, [...(byCage.get(key) ?? []), p]);
    });
  const cages: PortInfo[] = [];
  const aliases = new Map<number, string[]>();
  for (const twins of byCage.values()) {
    const [shown, ...rest] = [...twins].sort(
      (a, b) =>
        Number(linked(b)) - Number(linked(a)) ||
        Number(b.adminUp) - Number(a.adminUp) ||
        SPEED_RANK[b.portType] - SPEED_RANK[a.portType] ||
        a.id - b.id
    );
    cages.push(shown);
    if (rest.length) aliases.set(shown.id, rest.map(p => p.name));
  }
  const slot = (p: PortInfo) => {
    const parsed = parseName(p);
    return parsed ? `${parsed.bank}/${parsed.jack}` : p.name;
  };
  cages.sort((a, b) => slot(a).localeCompare(slot(b), undefined, { numeric: true }));

  return { modules, cages, extraCopper, aliases };
};
const isUp = (port: PortInfo) => port.adminUp && port.status !== 'down';
const hasTraffic = (port: PortInfo) => isUp(port) && port.inTrafficMbps + port.outTrafficMbps > 0;

const linkLed = (port: PortInfo): string => {
  if (!isUp(port)) return 'bg-slate-600/60';
  if (port.status === 'error') return 'bg-rose-500 shadow-[0_0_6px_1px] shadow-rose-500/70';
  if (port.status === 'warning') return 'bg-amber-400 shadow-[0_0_6px_1px] shadow-amber-400/70';
  return 'bg-emerald-400 shadow-[0_0_6px_1px] shadow-emerald-400/70';
};

const actLed = (port: PortInfo): string =>
  hasTraffic(port) ? 'bg-emerald-400 shadow-[0_0_6px_1px] shadow-emerald-400/70 animate-pulse' : 'bg-slate-600/60';

/** Speed name for the chassis subtitle, from what the copper ports negotiate. */
const copperSpeedName = (ports: PortInfo[]): string => {
  const speeds = ports.map(p => p.speed).filter(s => s && s !== '-');
  if (speeds.some(s => /10 Gbps/.test(s))) return '10 GIGABIT ETHERNET';
  if (speeds.some(s => /Gbps/.test(s))) return 'GIGABIT ETHERNET';
  if (speeds.some(s => /Mbps/.test(s))) return 'FAST ETHERNET';
  return 'GIGABIT ETHERNET';
};

/** Keeps the grid aligned where a number is missing (e.g. port 1 is an SFP uplink). */
const EmptyJack: React.FC<{ row: 'top' | 'bottom' }> = ({ row }) => (
  <span className="flex flex-col items-center gap-1" aria-hidden="true">
    {row === 'top' && <span className="text-[11px] leading-none">&nbsp;</span>}
    <span className="block w-11 h-10 rounded-[3px] border border-dashed border-slate-300 dark:border-slate-600" />
    {row === 'bottom' && <span className="text-[11px] leading-none">&nbsp;</span>}
  </span>
);

export const SwitchFaceplate: React.FC<SwitchFaceplateProps> = ({ device, ports, selectedPortId, onSelect }) => {
  const { t } = useLanguage();
  const { modules, cages, extraCopper, aliases } = layoutPorts(ports);
  const copper = modules.flatMap(m => m.front.map(f => f.port));
  const multi = modules.length > 1;

  /**
   * Columns by grid position, as on the chassis: odd on top, the next even underneath
   * (1 over 2, 3 over 4 ...), three columns to a block. A missing number leaves a gap
   * instead of shifting every port after it to the wrong row.
   */
  const blocksOf = (front: Module['front']) => {
    const columns = new Map<number, { top?: PortInfo; bottom?: PortInfo }>();
    front.forEach(({ port, pos }) => {
      const key = Math.ceil(pos / 2);
      const column = columns.get(key) ?? {};
      if (pos % 2 === 1) column.top = port;
      else column.bottom = port;
      columns.set(key, column);
    });
    const orderedColumns = [...columns.entries()].sort((a, b) => a[0] - b[0]);
    // A block holds three consecutive column numbers (1-6, 7-12, ...)
    const blockMap = new Map<number, Array<[number, { top?: PortInfo; bottom?: PortInfo }]>>();
    for (const entry of orderedColumns) {
      const b = Math.floor((entry[0] - 1) / (BLOCK / 2));
      blockMap.set(b, [...(blockMap.get(b) ?? []), entry]);
    }
    return [...blockMap.entries()].sort((a, b) => a[0] - b[0]).map(([, cols]) => cols);
  };
  /** A module of a multi-module chassis wraps into rows of BLOCKS_PER_ROW blocks; a fixed switch stays in one row. */
  const rowsOf = (blocks: ReturnType<typeof blocksOf>) => {
    if (!multi) return [blocks];
    const rows: Array<typeof blocks> = [];
    for (let i = 0; i < blocks.length; i += BLOCKS_PER_ROW) rows.push(blocks.slice(i, i + BLOCKS_PER_ROW));
    return rows;
  };

  const offline = device.status === 'offline';
  const anyFault = ports.some(p => p.manualFault || (isUp(p) && (p.status === 'error' || p.status === 'warning')));
  const anyTraffic = ports.some(hasTraffic);

  const statusLeds: Array<{ label: string; className: string; title: string }> = [
    {
      label: 'SYST',
      className: offline ? 'bg-rose-500 shadow-[0_0_6px_1px] shadow-rose-500/70' : 'bg-emerald-400 shadow-[0_0_6px_1px] shadow-emerald-400/70',
      title: offline ? t('faceplateSystOff') : t('faceplateSystOn'),
    },
    {
      label: 'STAT',
      className: offline
        ? 'bg-slate-500'
        : anyFault
          ? 'bg-amber-400 shadow-[0_0_6px_1px] shadow-amber-400/70'
          : 'bg-emerald-400 shadow-[0_0_6px_1px] shadow-emerald-400/70',
      title: anyFault ? t('faceplateStatFault') : t('faceplateStatOk'),
    },
    {
      label: 'ACT',
      className: anyTraffic ? 'bg-amber-400 shadow-[0_0_6px_1px] shadow-amber-400/70 animate-pulse' : 'bg-slate-500',
      title: anyTraffic ? t('faceplateActOn') : t('faceplateActOff'),
    },
  ];

  const tooltip = (port: PortInfo) =>
    `${port.name} · ${port.adminUp ? port.status.toUpperCase() : 'ADMIN DOWN'} · VLAN ${port.vlan}` +
    (isUp(port) ? ` · ${port.speed}` : '') +
    (aliases.has(port.id) ? ` · = ${aliases.get(port.id)!.join(', ')}` : '') +
    (port.manualFault ? ` · ${t('portManualFaultTitle')}${port.manualFaultNote ? `: ${port.manualFaultNote}` : ''}` : '');

  const ring = (port: PortInfo) =>
    selectedPortId === port.id
      ? 'ring-2 ring-sky-500 ring-offset-2 ring-offset-slate-200 dark:ring-offset-slate-700'
      : 'hover:ring-2 hover:ring-sky-300/70 hover:ring-offset-1 hover:ring-offset-slate-200 dark:hover:ring-offset-slate-700';

  /** One RJ45 jack with its number above (top row) or below (bottom row). */
  const jack = (port: PortInfo, row: 'top' | 'bottom', label: string = jackNumber(port)) => {
    const shut = !port.adminUp;
    const number = (
      <span
        className={`text-[11px] font-mono font-semibold leading-none ${
          selectedPortId === port.id ? 'text-sky-600 dark:text-sky-400' : shut || port.manualFault ? 'text-rose-500' : 'text-slate-700 dark:text-slate-200'
        }`}
      >
        {label}
      </span>
    );
    return (
      <button
        key={port.id}
        onClick={() => onSelect(port)}
        title={tooltip(port)}
        aria-label={tooltip(port)}
        className="flex flex-col items-center gap-1 focus:outline-none group"
      >
        {row === 'top' && number}
        <span className={`relative block w-11 h-10 rounded-[3px] bg-zinc-900 border border-zinc-950 shadow-inner transition-shadow ${ring(port)}`}>
          {/* The jack opening: a keyed slot with the contact pins */}
          <span className={`absolute left-1/2 -translate-x-1/2 ${row === 'top' ? 'top-1.5' : 'top-1.5'} w-7 h-5 bg-zinc-800 border border-zinc-700 rounded-[2px]`}>
            <span className="absolute left-1/2 -translate-x-1/2 bottom-0 w-3 h-1 bg-zinc-900" />
            <span className="absolute inset-x-1 top-0.5 h-1.5 flex justify-between">
              {Array.from({ length: 6 }).map((_, i) => (
                <span key={i} className={`w-px h-full ${shut ? 'bg-zinc-600' : 'bg-amber-400/80'}`} />
              ))}
            </span>
          </span>
          {/* LINK (left) and ACT (right) */}
          <span className={`absolute left-1 bottom-1 w-1.5 h-1.5 rounded-full ${linkLed(port)}`} />
          <span className={`absolute right-1 bottom-1 w-1.5 h-1.5 rounded-full ${actLed(port)}`} />
          {port.manualFault ? (
            <span className="absolute inset-0 flex items-center justify-center text-[10px] font-bold text-white bg-rose-600/85 border-2 border-rose-500 rounded-[3px]">
              {t('portManualFaultBadge')}
            </span>
          ) : (
            shut && (
              <span className="absolute inset-0 flex items-center justify-center text-[9px] font-bold font-mono text-rose-400 bg-zinc-950/60 rounded-[3px]">
                OFF
              </span>
            )
          )}
        </span>
        {row === 'bottom' && number}
      </button>
    );
  };

  /** An SFP cage: a wide dark slot with one LED. */
  const cage = (port: PortInfo) => {
    const shut = !port.adminUp;
    return (
      <button
        key={port.id}
        onClick={() => onSelect(port)}
        title={tooltip(port)}
        aria-label={tooltip(port)}
        className="flex flex-col items-center gap-1 focus:outline-none"
      >
        <span className={`relative block w-16 h-9 rounded-[3px] bg-zinc-800 border border-zinc-950 shadow-inner transition-shadow ${ring(port)}`}>
          <span className="absolute inset-x-1.5 top-1.5 bottom-3 bg-zinc-950 rounded-[2px] border border-zinc-700" />
          <span className={`absolute left-1.5 bottom-1 w-1.5 h-1.5 rounded-full ${linkLed(port)}`} />
          <span className="absolute right-1.5 bottom-0.5 text-[7px] font-mono text-zinc-500">{port.portType}</span>
          {port.manualFault ? (
            <span className="absolute inset-0 flex items-center justify-center text-[10px] font-bold text-white bg-rose-600/85 border-2 border-rose-500 rounded-[3px]">
              {t('portManualFaultBadge')}
            </span>
          ) : (
            shut && (
              <span className="absolute inset-0 flex items-center justify-center text-[9px] font-bold font-mono text-rose-400 bg-zinc-950/60 rounded-[3px]">
                OFF
              </span>
            )
          )}
        </span>
        <span
          className={`text-[10px] font-mono font-semibold leading-none ${
            selectedPortId === port.id ? 'text-sky-600 dark:text-sky-400' : shut || port.manualFault ? 'text-rose-500' : 'text-slate-700 dark:text-slate-200'
          }`}
        >
          {shortName(port.name)}
        </span>
      </button>
    );
  };

  return (
    <div className="overflow-x-auto pb-1">
      <div className="min-w-max rounded-xl border border-slate-300 dark:border-slate-600 bg-gradient-to-b from-slate-100 via-slate-200 to-slate-300 dark:from-slate-600 dark:via-slate-700 dark:to-slate-800 p-5 shadow-[inset_0_1px_0_rgba(255,255,255,0.6)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]">
        {/* Model and system LEDs */}
        <div className="flex items-start justify-between gap-6 mb-4">
          <div>
            <div className="text-base font-bold font-mono tracking-wide text-slate-800 dark:text-slate-100">
              {device.model || device.name}
            </div>
            <div className="text-[10px] font-mono tracking-[0.15em] text-slate-500 dark:text-slate-300">
              {copper.length} PORT {copperSpeedName(copper)}
              {cages.length > 0 && ` · ${cages.length} UPLINK`}
            </div>
          </div>
          <div className="flex items-center gap-3.5">
            {statusLeds.map(led => (
              <span key={led.label} title={led.title} className="flex items-center gap-1.5 text-[10px] font-mono font-semibold text-slate-600 dark:text-slate-300">
                <span className={`w-2 h-2 rounded-full ${led.className}`} />
                {led.label}
              </span>
            ))}
          </div>
        </div>

        {/* Copper blocks: 1 3 5 over 2 4 6. A chassis or stack gets one framed module per line card / member, the jack numbers inside it restart at 1 and the header carries the prefix (Gi1/0) */}
        <div className={multi ? 'flex flex-col gap-4' : undefined}>
          {modules.map(module => {
            const rows = rowsOf(blocksOf(module.front));
            const first = module.front[0]?.port;
            const last = module.front[module.front.length - 1]?.port;
            const body = rows.map((blocks, r) => (
              <div key={r} className="flex flex-wrap gap-3">
                {blocks.map((cols, b) => (
                  <div
                    key={b}
                    className="flex gap-2 rounded-md border border-slate-300 dark:border-slate-500 bg-slate-200/70 dark:bg-slate-700/60 px-2.5 py-2 shadow-[inset_0_1px_2px_rgba(0,0,0,0.08)]"
                  >
                    {cols.map(([key, column]) => (
                      <div key={key} className="flex flex-col gap-2">
                        {column.top ? jack(column.top, 'top') : <EmptyJack row="top" />}
                        {column.bottom ? jack(column.bottom, 'bottom') : <EmptyJack row="bottom" />}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            ));
            if (!multi) return <React.Fragment key={module.prefix}>{body}</React.Fragment>;
            return (
              <div key={module.prefix} className="rounded-lg border border-slate-400/60 dark:border-slate-500 bg-slate-300/30 dark:bg-slate-800/30 p-3">
                <div className="mb-2 text-[10px] font-mono font-bold tracking-[0.15em] text-slate-600 dark:text-slate-300">
                  {module.prefix}
                  {first && last ? ` · ${jackNumber(first)}–${jackNumber(last)}` : ''}
                </div>
                <div className="flex flex-col gap-3">{body}</div>
              </div>
            );
          })}
        </div>

        {/* Bottom strip, set off from the copper blocks: LED legend left, uplinks right */}
        <div className="mt-5 pt-4 border-t border-slate-300/80 dark:border-slate-600 flex items-end justify-between gap-6">
          <div className="text-[10px] font-mono leading-relaxed text-slate-500 dark:text-slate-300">
            <div>LINK / ACT</div>
            <div>{copper.some(p => p.duplex === 'Full') ? 'FULL DUPLEX' : 'AUTO'}</div>
          </div>
          <div className="flex items-end gap-4">
            {extraCopper.length > 0 && (
              // Management port, a second stack member's ports, dual-purpose copper uplinks
              <div className="rounded-md border border-slate-300 dark:border-slate-500 bg-slate-200/70 dark:bg-slate-700/60 px-3 pt-2 pb-2 shadow-[inset_0_1px_2px_rgba(0,0,0,0.08)]">
                <div className="mb-2 text-[10px] font-mono font-bold tracking-[0.15em] text-slate-600 dark:text-slate-300">
                  {t('faceplateOtherPorts')}
                </div>
                <div className="flex gap-2">{extraCopper.map(p => jack(p, 'bottom', shortName(p.name)))}</div>
              </div>
            )}
            {cages.length > 0 && (
              // Its own framed module, like the uplink section on the chassis
              <div className="rounded-md border-2 border-sky-300/70 dark:border-sky-700/70 bg-slate-300/50 dark:bg-slate-800/60 px-3 pt-2 pb-3 shadow-[inset_0_1px_2px_rgba(0,0,0,0.08)]">
                <div className="mb-2 flex items-center justify-between gap-4">
                  <span className="text-[10px] font-mono font-bold tracking-[0.15em] text-sky-700 dark:text-sky-300">
                    {t('faceplateUplinks')}
                  </span>
                  <span className="text-[9px] font-mono text-slate-500 dark:text-slate-400">
                    {[...new Set(cages.map(p => p.portType))].join(' / ')}
                  </span>
                </div>
                <div className="flex gap-3">{cages.map(p => cage(p))}</div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
