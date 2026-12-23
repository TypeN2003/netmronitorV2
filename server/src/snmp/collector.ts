import {
  SnmpSession,
  SnmpError,
  withSnmp,
  asInt,
  asBigInt,
  asString,
  asMac,
  type SnmpTarget,
  type SnmpValue,
} from './client.js';
import {
  SYSTEM,
  IF_MIB,
  IP_MIB,
  IF_ADMIN_STATUS,
  IF_OPER_STATUS,
  PHYSICAL_IF_TYPES,
  LAG_IF_TYPE,
  AGGREGATE_IF_NAME,
  INTERNAL_IF_DESCR,
  ETHERLIKE,
  ENTITY_MIB,
  ENTITY_SENSOR,
  HOST_RESOURCES,
  Q_BRIDGE,
  POE,
  LLDP,
  CDP,
  CISCO,
  ARUBA,
  FORTINET,
  JUNIPER,
  detectVendor,
  VENDOR_LABEL,
  type Vendor,
} from './oids.js';
import { formatUptimeFromTimeticks } from '../utils/time.js';
import { env } from '../env.js';

// ---------------------------------------------------------------- result shapes

export interface PolledInterface {
  ifIndex: number;
  /** ifName when the agent supports it, else ifDescr — the name shown on the Ports page. */
  name: string;
  description: string;
  ifType: number;
  isPhysical: boolean;
  adminUp: boolean;
  operUp: boolean;
  speedMbps: number;
  speedLabel: string;
  portType: 'RJ45' | 'SFP' | 'SFP+' | 'QSFP';
  duplex: 'Full' | 'Half' | 'Auto';
  inOctets: bigint | null;
  outOctets: bigint | null;
  errorTotal: bigint;
  fcsErrors: bigint;
  errDisabled: boolean;
  vlan: number;
  poeWatts: number;
  /** null = the switch reports no PoE for this port (no PoE hardware, or not mapped) */
  poeStatus: PoeStatus | null;
  connectedMac: string | null;
  mac: string;
}

export type PoeStatus = 'delivering' | 'searching' | 'disabled' | 'fault';

/**
 * PoE state of one port from POWER-ETHERNET-MIB. Admin-disabled ("power inline never")
 * wins over the detection state; a port drawing power counts as delivering even when the
 * switch only fills in the Cisco watts table.
 */
const poeStatusFor = (adminEnable: number, detection: number, watts: number): PoeStatus | null => {
  if (adminEnable === 2 || detection === 1) return 'disabled';
  if (watts > 0 || detection === 3) return 'delivering';
  if (detection === 4 || detection === 6) return 'fault';
  if (detection === 2 || detection === 5 || adminEnable === 1) return 'searching';
  return null;
};

/** One LLDP/CDP neighbour: what is plugged into one of our ports. */
export interface PolledNeighbor {
  ifIndex: number;
  /** Our interface name, e.g. Gi1/0/48 */
  localPort: string;
  /** The neighbour's sysName / CDP device id, domain suffix stripped */
  remoteName: string;
  /** The neighbour's interface, e.g. Gi1/0/1 */
  remotePort: string;
  /** Management IPv4 the neighbour advertised, when it advertised one */
  remoteIp: string | null;
  protocol: 'lldp' | 'cdp';
  /**
   * The Port-channel this port belongs to (e.g. "Po1"), read from the device's own ifStackTable;
   * null for a plain cable. Only ports in the same Port-channel are one EtherChannel link.
   */
  bundle: string | null;
}

export interface PolledVlan {
  id: number;
  name: string;
}

/**
 * A VLAN this device routes: its SVI ("interface Vlan305") has an IP address, so this
 * device is that VLAN's gateway. The same VLAN number on another L3 switch with its own
 * SVI is a different network (VTP transparent, e.g. VLAN 305 = 10.55.10.0/24 on R101C
 * but 10.55.31.0/24 on R330A).
 */
export interface PolledSvi {
  vlanId: number;
  /** The SVI address, i.e. the VLAN's default gateway, e.g. 10.55.10.1 */
  ip: string;
  /** Network in CIDR form, e.g. 10.55.10.0/24 */
  subnet: string;
}

export interface PollSuccess {
  reachable: true;
  /** SNMP round-trip time for the system GET, used in place of an ICMP ping. */
  responseMs: number;
  sysName: string;
  sysDescr: string;
  sysObjectID: string;
  sysLocation: string;
  uptimeTicks: number;
  uptime: string;
  vendor: Vendor;
  vendorLabel: string;
  model: string;
  firmware: string;
  serial: string;
  mac: string;
  cpu: number;
  ram: number;
  /** null when no sensor answered (see `missing`) */
  temp: number | null;
  interfaces: PolledInterface[];
  vlans: PolledVlan[];
  /** VLANs whose gateway is this device (empty on a pure L2 switch) */
  svis: PolledSvi[];
  neighbors: PolledNeighbor[];
  /** OIDs the agent did not answer. Surfaced so the UI can explain a 0% CPU reading. */
  missing: string[];
}

export interface PollFailure {
  reachable: false;
  error: string;
  responseMs: number;
}

export type PollResult = PollSuccess | PollFailure;

// ---------------------------------------------------------------- helpers

const clampPercent = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
};

const average = (values: number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;

const numbersFrom = (table: Map<string, SnmpValue>): number[] =>
  [...table.values()].map(v => asInt(v, Number.NaN)).filter(n => Number.isFinite(n));

/** `10 Gbps` / `1 Gbps` / `100 Mbps` — matches the labels already used on the Ports page. */
const speedLabelFor = (mbps: number, operUp: boolean): string => {
  if (!operUp || mbps <= 0) return '-';
  if (mbps >= 1000 && mbps % 1000 === 0) return `${mbps / 1000} Gbps`;
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(1)} Gbps`;
  return `${mbps} Mbps`;
};

/**
 * Port media, inferred from the interface name first and the negotiated speed second.
 * Agents do not report connector type, and a 10G port that is currently down still has
 * an SFP+ cage, so the name wins when it says so.
 */
const portTypeFor = (name: string, speedMbps: number): 'RJ45' | 'SFP' | 'SFP+' | 'QSFP' => {
  const n = name.toLowerCase();
  if (/hundredgig|fortygig|^fo|^hu|qsfp/.test(n)) return 'QSFP';
  if (/twentyfivegig|tengig|^te\d|^xe-|sfp\+/.test(n)) return 'SFP+';
  if (speedMbps >= 40000) return 'QSFP';
  if (speedMbps >= 10000) return 'SFP+';
  // Catalyst 3650/3850/9200/9300: slot x/1/y is the uplink network module, so a
  // GigabitEthernet there is a 1G SFP cage (Gi1/1/1-4), not a front copper jack.
  if (/^gi(gabitethernet)?\d+\/1\/\d+$/.test(n)) return 'SFP';
  return 'RJ45';
};

const DUPLEX_BY_CODE: Record<number, 'Full' | 'Half' | 'Auto'> = {
  1: 'Auto', // unknown
  2: 'Half',
  3: 'Full',
};

/**
 * Cisco reports PoE draw indexed by `group.port`, not by ifIndex, so the port number
 * is read out of the interface name. Groups start at 1 (one per stack member):
 *   GigabitEthernet1/0/7 (Catalyst 2960-S/X, 3850, 9200) -> 1.7, Gi2/0/7 -> 2.7
 *   FastEthernet0/7      (Catalyst 2960 / 2960-Plus, slot 0) -> 1.7
 * Best effort: anything we cannot map stays at 0 W.
 */
export const poeKeyFor = (name: string): { key: string; kind: string } | null => {
  const kind = /^[A-Za-z-]+/.exec(name.trim())?.[0].toLowerCase() ?? '';
  const three = /(\d+)\/\d+\/(\d+)$/.exec(name);
  if (three) return { key: `${three[1]}.${three[2]}`, kind };
  const two = /(\d+)\/(\d+)$/.exec(name);
  if (!two) return null;
  // Fixed-config switches number their only slot 0, but the PoE group of that slot is 1
  const group = Number(two[1]) === 0 ? 1 : Number(two[1]);
  return { key: `${group}.${two[2]}`, kind };
};

/**
 * Which interface each PoE entry belongs to. Two interfaces can share a key: on a 2960
 * FastEthernet0/1 and the uplink GigabitEthernet0/1 both read as 1.1, on a 2960-X
 * Gi1/0/1 and Te1/0/1 too. The PoE ports are the large group of access ports, so a key
 * goes to the interface kind that has the most PoE entries; the uplinks get nothing.
 */
export const assignPoeToInterfaces = (
  names: Map<string, string>,
  poeKeys: Iterable<string>
): Map<string, string> => {
  const present = new Set(poeKeys);
  const byKey = new Map<string, Array<{ index: string; kind: string }>>();
  const kindHits = new Map<string, number>();
  for (const [index, name] of names) {
    const parsed = poeKeyFor(name);
    if (!parsed || !present.has(parsed.key)) continue;
    byKey.set(parsed.key, [...(byKey.get(parsed.key) ?? []), { index, kind: parsed.kind }]);
    kindHits.set(parsed.kind, (kindHits.get(parsed.kind) ?? 0) + 1);
  }
  const keyByIndex = new Map<string, string>();
  for (const [key, candidates] of byKey) {
    const best = [...candidates].sort((a, b) => (kindHits.get(b.kind) ?? 0) - (kindHits.get(a.kind) ?? 0))[0];
    keyByIndex.set(best.index, key);
  }
  return keyByIndex;
};

/** `1.0.26.182.25.101` (dotted-decimal MAC used as an FDB index) -> `00:1A:B6:19:65:xx`. */
const macFromFdbIndex = (index: string): string | null => {
  const parts = index.split('.').map(Number);
  // Q-BRIDGE prefixes the index with the VLAN id; the classic bridge MIB does not.
  const macBytes = parts.length === 7 ? parts.slice(1) : parts.length === 6 ? parts : null;
  if (!macBytes || macBytes.some(b => !Number.isFinite(b) || b < 0 || b > 255)) return null;
  return macBytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
};

// ---------------------------------------------------------------- resource metrics

const readCpu = async (session: SnmpSession, vendor: Vendor, missing: string[]): Promise<number> => {
  if (vendor === 'cisco') {
    const table = await session.tryWalk(CISCO.cpmCPUTotal5minRev);
    const loads = numbersFrom(table);
    if (loads.length > 0) return clampPercent(average(loads));
    const legacy = await session.getOne(CISCO.avgBusy5).catch(() => null);
    if (legacy !== null) return clampPercent(asInt(legacy));
  }

  if (vendor === 'aruba') {
    const procurve = await session.getOne(ARUBA.hpSwitchCpuStat).catch(() => null);
    if (procurve !== null) return clampPercent(asInt(procurve));
    const cx = numbersFrom(await session.tryWalk(ARUBA.arubaWiredCpuUtil));
    if (cx.length > 0) return clampPercent(average(cx));
  }

  if (vendor === 'fortinet') {
    const value = await session.getOne(FORTINET.fgSysCpuUsage).catch(() => null);
    if (value !== null) return clampPercent(asInt(value));
  }

  if (vendor === 'juniper') {
    const loads = numbersFrom(await session.tryWalk(JUNIPER.jnxOperatingCPU));
    // Routing engines report 0 for line cards; take the busiest real value
    const busy = loads.filter(n => n > 0);
    if (busy.length > 0) return clampPercent(Math.max(...busy));
  }

  // HOST-RESOURCES-MIB works on most Linux-based NOS and on servers
  const hrLoads = numbersFrom(await session.tryWalk(HOST_RESOURCES.hrProcessorLoad));
  if (hrLoads.length > 0) return clampPercent(average(hrLoads));

  missing.push('cpu');
  return 0;
};

const readRam = async (session: SnmpSession, vendor: Vendor, missing: string[]): Promise<number> => {
  if (vendor === 'cisco') {
    const [used, free] = await Promise.all([
      session.tryWalk(CISCO.ciscoMemoryPoolUsed),
      session.tryWalk(CISCO.ciscoMemoryPoolFree),
    ]);
    // Pool 1 is the processor pool; sum every pool the device exposes
    let usedBytes = 0;
    let totalBytes = 0;
    for (const [index, usedValue] of used) {
      const u = asInt(usedValue);
      const f = asInt(free.get(index));
      usedBytes += u;
      totalBytes += u + f;
    }
    if (totalBytes > 0) return clampPercent((usedBytes / totalBytes) * 100);
  }

  if (vendor === 'aruba') {
    const [total, alloc] = await Promise.all([
      session.tryWalk(ARUBA.hpLocalMemTotalBytes),
      session.tryWalk(ARUBA.hpLocalMemAllocBytes),
    ]);
    let totalBytes = 0;
    let allocBytes = 0;
    for (const [index, totalValue] of total) {
      totalBytes += asInt(totalValue);
      allocBytes += asInt(alloc.get(index));
    }
    if (totalBytes > 0) return clampPercent((allocBytes / totalBytes) * 100);
    const cx = numbersFrom(await session.tryWalk(ARUBA.arubaWiredMemUtil));
    if (cx.length > 0) return clampPercent(average(cx));
  }

  if (vendor === 'fortinet') {
    const value = await session.getOne(FORTINET.fgSysMemUsage).catch(() => null);
    if (value !== null) return clampPercent(asInt(value));
  }

  if (vendor === 'juniper') {
    const buffers = numbersFrom(await session.tryWalk(JUNIPER.jnxOperatingBuffer)).filter(n => n > 0);
    if (buffers.length > 0) return clampPercent(Math.max(...buffers));
  }

  // HOST-RESOURCES-MIB: find the storage row typed as physical RAM
  const [types, descrs, units, sizes, useds] = await Promise.all([
    session.tryWalk(HOST_RESOURCES.hrStorageType),
    session.tryWalk(HOST_RESOURCES.hrStorageDescr),
    session.tryWalk(HOST_RESOURCES.hrStorageAllocationUnits),
    session.tryWalk(HOST_RESOURCES.hrStorageSize),
    session.tryWalk(HOST_RESOURCES.hrStorageUsed),
  ]);
  const rows: HrStorageRow[] = [...types].map(([index, type]) => ({
    type: asString(type).replace(/^\./, ''),
    descr: asString(descrs.get(index)),
    units: asInt(units.get(index)),
    size: asInt(sizes.get(index)),
    used: asInt(useds.get(index)),
  }));
  const percent = ramPercentFromHrStorage(rows);
  if (percent !== null) return percent;

  missing.push('ram');
  return 0;
};

export interface HrStorageRow {
  type: string;
  descr: string;
  units: number;
  size: number;
  used: number;
}

/**
 * RAM % from hrStorageTable. net-snmp on Linux counts page cache and buffers as "used"
 * in the Physical memory row, so a server whose free RAM is all file cache (MongoDB)
 * would read 80-90 %. When the agent also publishes the "Memory buffers" and
 * "Cached memory" rows (net-snmp does), subtract them so the figure matches `free`.
 * Agents without those rows keep the plain used/size ratio.
 */
export const ramPercentFromHrStorage = (rows: HrStorageRow[]): number | null => {
  const bytes = (row: HrStorageRow, field: 'size' | 'used'): number =>
    row[field] * (row.units > 0 ? row.units : 1);
  const ram = rows.find(row => row.type === HOST_RESOURCES.typeRam && row.size > 0);
  if (!ram) return null;

  const total = bytes(ram, 'size');
  let used = bytes(ram, 'used');
  for (const row of rows) {
    if (row === ram || row.type === HOST_RESOURCES.typeRam) continue;
    const name = row.descr.trim().toLowerCase();
    if (name === 'memory buffers' || name === 'cached memory') used -= bytes(row, 'used');
  }
  return clampPercent((Math.max(0, used) / total) * 100);
};

const readTemperature = async (session: SnmpSession, vendor: Vendor, missing: string[]): Promise<number> => {
  const plausible = (values: number[]): number[] => values.filter(n => n > 0 && n < 120);

  if (vendor === 'cisco') {
    const temps = plausible(numbersFrom(await session.tryWalk(CISCO.ciscoEnvMonTemperatureValue)));
    if (temps.length > 0) return Math.round(Math.max(...temps));
  }

  if (vendor === 'fortinet') {
    const temps = plausible(numbersFrom(await session.tryWalk(FORTINET.fgHwSensorEntValue)));
    if (temps.length > 0) return Math.round(Math.max(...temps));
  }

  if (vendor === 'juniper') {
    const temps = plausible(numbersFrom(await session.tryWalk(JUNIPER.jnxOperatingTemp)));
    if (temps.length > 0) return Math.round(Math.max(...temps));
  }

  // ENTITY-SENSOR-MIB: celsius sensors, scaled by entPhySensorPrecision
  const [sensorTypes, values, precisions] = await Promise.all([
    session.tryWalk(ENTITY_SENSOR.entPhySensorType),
    session.tryWalk(ENTITY_SENSOR.entPhySensorValue),
    session.tryWalk(ENTITY_SENSOR.entPhySensorPrecision),
  ]);
  const celsius: number[] = [];
  for (const [index, type] of sensorTypes) {
    if (asInt(type) !== ENTITY_SENSOR.celsius) continue;
    const precision = asInt(precisions.get(index), 0);
    const raw = asInt(values.get(index), Number.NaN);
    if (!Number.isFinite(raw)) continue;
    celsius.push(precision > 0 ? raw / 10 ** precision : raw);
  }
  const temps = plausible(celsius);
  if (temps.length > 0) return Math.round(Math.max(...temps));

  missing.push('temp');
  return 0;
};

// ---------------------------------------------------------------- identity

/** Model and firmware: ENTITY-MIB chassis row first, then whatever sysDescr admits. */
const readIdentity = async (
  session: SnmpSession,
  vendor: Vendor,
  sysDescr: string
): Promise<{ model: string; firmware: string; serial: string }> => {
  let model = '';
  let firmware = '';
  let serial = '';

  const [classes, models, softwareRevs, serials] = await Promise.all([
    session.tryWalk(ENTITY_MIB.entPhysicalClass),
    session.tryWalk(ENTITY_MIB.entPhysicalModelName),
    session.tryWalk(ENTITY_MIB.entPhysicalSoftwareRev),
    session.tryWalk(ENTITY_MIB.entPhysicalSerialNum),
  ]);

  const chassisIndex = [...classes.entries()].find(([, c]) => asInt(c) === ENTITY_MIB.classChassis)?.[0];
  const pickFrom = (table: Map<string, SnmpValue>): string => {
    if (chassisIndex) {
      const value = asString(table.get(chassisIndex));
      if (value) return value;
    }
    for (const value of table.values()) {
      const text = asString(value);
      if (text) return text;
    }
    return '';
  };

  model = pickFrom(models);
  // Cisco ISR G2 reports "15.6(3)M4, RELEASE SOFTWARE (fc1)": keep the version only
  firmware = pickFrom(softwareRevs).split(',')[0].trim();
  serial = pickFrom(serials);

  if (vendor === 'fortinet' && !firmware) {
    firmware = asString(await session.getOne(FORTINET.fgSysVersion).catch(() => null));
  }

  if (!firmware) {
    // "Cisco IOS Software, ..., Version 17.09.03a, RELEASE SOFTWARE" -> "17.09.03a"
    const version = /Version\s+([\w.()-]+)/i.exec(sysDescr)?.[1];
    firmware = version ?? sysDescr.split(/[,\n]/)[0]?.trim() ?? '-';
  }

  if (!model) {
    // ArubaOS/ProCurve put the model at the start of sysDescr
    const guess = /^([A-Za-z0-9-]+(?:\s+[A-Za-z0-9-]+){0,3})/.exec(sysDescr.trim())?.[1];
    model = guess ?? '';
  }

  return { model: model.slice(0, 120), firmware: firmware.slice(0, 120), serial: serial.slice(0, 80) };
};

// ---------------------------------------------------------------- interfaces

const readInterfaces = async (session: SnmpSession, vendor: Vendor): Promise<PolledInterface[]> => {
  const [descrs, names, aliases, types, highSpeeds, speeds, adminStatuses, operStatuses, physAddresses] =
    await Promise.all([
      session.tryWalk(IF_MIB.ifDescr),
      session.tryWalk(IF_MIB.ifName),
      session.tryWalk(IF_MIB.ifAlias),
      session.tryWalk(IF_MIB.ifType),
      session.tryWalk(IF_MIB.ifHighSpeed),
      session.tryWalk(IF_MIB.ifSpeed),
      session.tryWalk(IF_MIB.ifAdminStatus),
      session.tryWalk(IF_MIB.ifOperStatus),
      session.tryWalk(IF_MIB.ifPhysAddress),
    ]);

  if (types.size === 0 && descrs.size === 0) return [];

  const [inOctets, outOctets, inErrors, outErrors, inDiscards, outDiscards] = await Promise.all([
    session.tryWalk(IF_MIB.ifHCInOctets),
    session.tryWalk(IF_MIB.ifHCOutOctets),
    session.tryWalk(IF_MIB.ifInErrors),
    session.tryWalk(IF_MIB.ifOutErrors),
    session.tryWalk(IF_MIB.ifInDiscards),
    session.tryWalk(IF_MIB.ifOutDiscards),
  ]);

  const [fcsErrors, duplexes] = await Promise.all([
    session.tryWalk(ETHERLIKE.dot3StatsFCSErrors),
    session.tryWalk(ETHERLIKE.dot3StatsDuplexStatus),
  ]);

  // Access VLAN per port: Cisco has its own table, everyone else uses dot1qPvid
  const vlanByIf =
    vendor === 'cisco'
      ? await session.tryWalk(CISCO.vmVlan).then(async table =>
          table.size > 0 ? table : session.tryWalk(Q_BRIDGE.dot1qPvid)
        )
      : await session.tryWalk(Q_BRIDGE.dot1qPvid);

  const errDisabled = vendor === 'cisco' ? await session.tryWalk(CISCO.cErrDisableIfStatusCause) : new Map();
  const poeDraw = vendor === 'cisco' ? await session.tryWalk(POE.cpeExtPsePortPwrConsumption) : new Map();
  // Standard PoE state, every vendor; both tables are empty on a switch without PoE
  const poeAdmin = await session.tryWalk(POE.pethPsePortAdminEnable);
  const poeDetection = poeAdmin.size > 0 ? await session.tryWalk(POE.pethPsePortDetectionStatus) : new Map();

  const connectedMacByIf = env.snmp.collectFdb ? await readForwardingTable(session) : new Map<number, string>();

  // cErrDisableIfStatusCause is indexed by ifIndex.vlanIndex — collapse to the ifIndex
  const errDisabledIfIndexes = new Set<number>();
  for (const key of errDisabled.keys()) {
    const ifIndex = Number(key.split('.')[0]);
    if (Number.isFinite(ifIndex)) errDisabledIfIndexes.add(ifIndex);
  }

  const indexes = new Set<string>([...types.keys(), ...descrs.keys(), ...names.keys()]);
  const result: PolledInterface[] = [];

  const interfaceNames = new Map<string, string>();
  for (const index of indexes) {
    interfaceNames.set(index, asString(names.get(index)) || asString(descrs.get(index)));
  }
  const poeKeyByIndex = assignPoeToInterfaces(
    interfaceNames,
    new Set<string>([...poeDraw.keys(), ...poeAdmin.keys(), ...poeDetection.keys()])
  );

  for (const index of indexes) {
    const ifIndex = Number(index);
    if (!Number.isFinite(ifIndex)) continue;

    const ifType = asInt(types.get(index), 0);
    const descr = asString(descrs.get(index));
    const name = asString(names.get(index)) || descr || `if${ifIndex}`;
    const alias = asString(aliases.get(index));

    const adminUp = asInt(adminStatuses.get(index), IF_ADMIN_STATUS.up) === IF_ADMIN_STATUS.up;
    const operUp = asInt(operStatuses.get(index), IF_OPER_STATUS.down) === IF_OPER_STATUS.up;

    // ifHighSpeed is in Mbps; ifSpeed is bits/s and saturates at 4.29 Gbps
    const highSpeed = asInt(highSpeeds.get(index), 0);
    const speedMbps = highSpeed > 0 ? highSpeed : Math.round(asInt(speeds.get(index), 0) / 1_000_000);

    const errorTotal =
      BigInt(asInt(inErrors.get(index))) +
      BigInt(asInt(outErrors.get(index))) +
      BigInt(asInt(inDiscards.get(index))) +
      BigInt(asInt(outDiscards.get(index)));

    const poeKey = poeKeyByIndex.get(index);
    const poeMilliwatts = poeKey ? asInt(poeDraw.get(poeKey), 0) : 0;
    const poeStatus = poeKey
      ? poeStatusFor(asInt(poeAdmin.get(poeKey), 0), asInt(poeDetection.get(poeKey), 0), poeMilliwatts)
      : null;

    result.push({
      ifIndex,
      name,
      description: alias || descr,
      ifType,
      isPhysical: PHYSICAL_IF_TYPES.has(ifType) && !INTERNAL_IF_DESCR.test(descr),
      adminUp,
      operUp,
      speedMbps,
      speedLabel: speedLabelFor(speedMbps, operUp),
      portType: portTypeFor(name, speedMbps),
      duplex: DUPLEX_BY_CODE[asInt(duplexes.get(index), 1)] ?? 'Auto',
      inOctets: asBigInt(inOctets.get(index)),
      outOctets: asBigInt(outOctets.get(index)),
      errorTotal,
      fcsErrors: asBigInt(fcsErrors.get(index)) ?? 0n,
      errDisabled: errDisabledIfIndexes.has(ifIndex),
      vlan: asInt(vlanByIf.get(index), 1) || 1,
      poeWatts: poeMilliwatts > 0 ? Math.round((poeMilliwatts / 1000) * 10) / 10 : 0,
      poeStatus,
      connectedMac: connectedMacByIf.get(ifIndex) ?? null,
      mac: asMac(physAddresses.get(index)),
    });
  }

  return result.sort((a, b) => a.ifIndex - b.ifIndex);
};

/**
 * Bridge forwarding table -> one learned MAC per port, so the Ports page can show
 * what is plugged in. Access ports normally have exactly one; uplinks have hundreds,
 * so a port with many MACs is left blank rather than showing an arbitrary one.
 */
const readForwardingTable = async (session: SnmpSession): Promise<Map<number, string>> => {
  const qBridge = await session.tryWalk(Q_BRIDGE.dot1qTpFdbPort, 40);
  const table = qBridge.size > 0 ? qBridge : await session.tryWalk(Q_BRIDGE.dot1dTpFdbPort, 40);
  if (table.size === 0) return new Map();

  // FDB entries point at a bridge port number, which is not the ifIndex
  const bridgePortToIfIndex = await session.tryWalk(Q_BRIDGE.dot1dBasePortIfIndex);

  const macsByIfIndex = new Map<number, string[]>();
  for (const [index, portValue] of table) {
    const bridgePort = asInt(portValue, 0);
    if (bridgePort <= 0) continue;
    const ifIndex = asInt(bridgePortToIfIndex.get(String(bridgePort)), bridgePort);
    const mac = macFromFdbIndex(index);
    if (!mac) continue;
    const list = macsByIfIndex.get(ifIndex) ?? [];
    if (list.length < 5) list.push(mac);
    macsByIfIndex.set(ifIndex, list);
  }

  const result = new Map<number, string>();
  for (const [ifIndex, macs] of macsByIfIndex) {
    if (macs.length === 1) result.set(ifIndex, macs[0]);
  }
  return result;
};

// ---------------------------------------------------------------- LLDP / CDP neighbours

/** "core-sw-01.fitm.local" -> "core-sw-01": devices are named without the domain here. */
const shortHostName = (name: string): string => name.trim().split('.')[0] ?? name.trim();

/** Printable OctetString, or '' when the value is binary (a MAC-format port id, say). */
const printable = (value: SnmpValue | undefined): string => {
  const text = asString(value);
  return /^[ -~]+$/.test(text) ? text : '';
};

/** IPv4 from a 4-byte OctetString (CDP address, LLDP chassis id). */
const ipv4From = (value: SnmpValue | undefined): string | null => {
  if (!Buffer.isBuffer(value) || value.length !== 4) return null;
  return [...value].join('.');
};

/**
 * Who is on the other end of each port. LLDP first (every vendor), CDP as the fallback
 * on Cisco gear where LLDP is often switched off. Empty when the agent has neither.
 */
const readNeighbors = async (
  session: SnmpSession,
  interfaces: PolledInterface[],
  missing: string[]
): Promise<PolledNeighbor[]> => {
  const byIfIndex = new Map(interfaces.map(i => [i.ifIndex, i]));
  const byName = new Map(interfaces.map(i => [i.name.toLowerCase(), i]));
  const result: PolledNeighbor[] = [];

  const [remNames, remPortIds, remPortDescs, remPortSubtypes] = await Promise.all([
    session.tryWalk(LLDP.lldpRemSysName),
    session.tryWalk(LLDP.lldpRemPortId),
    session.tryWalk(LLDP.lldpRemPortDesc),
    session.tryWalk(LLDP.lldpRemPortIdSubtype),
  ]);

  if (remNames.size > 0 || remPortIds.size > 0) {
    const [locPortIds, locPortDescs, manAddrs] = await Promise.all([
      session.tryWalk(LLDP.lldpLocPortId),
      session.tryWalk(LLDP.lldpLocPortDesc),
      session.tryWalk(LLDP.lldpRemManAddrIfSubtype),
    ]);

    // localPortNum.remIndex -> first IPv4 management address
    const ipByRemote = new Map<string, string>();
    for (const key of manAddrs.keys()) {
      const parts = key.split('.').map(Number);
      // timeMark.localPortNum.remIndex.subtype(1=ipv4).len(4).a.b.c.d
      if (parts.length >= 9 && parts[3] === 1 && parts[4] === 4) {
        const remoteKey = `${parts[1]}.${parts[2]}`;
        if (!ipByRemote.has(remoteKey)) ipByRemote.set(remoteKey, parts.slice(5, 9).join('.'));
      }
    }

    /** lldpLocPortNum is usually the ifIndex, but not on every vendor: match the name first. */
    const localInterface = (portNum: number): PolledInterface | undefined => {
      for (const table of [locPortIds, locPortDescs]) {
        const name = printable(table.get(String(portNum))).toLowerCase();
        if (name && byName.has(name)) return byName.get(name);
      }
      return byIfIndex.get(portNum);
    };

    const keys = new Set([...remNames.keys(), ...remPortIds.keys()]);
    for (const key of keys) {
      const [, localPortNum, remIndex] = key.split('.').map(Number);
      const local = localInterface(localPortNum);
      if (!local) continue;
      // Subtypes 3 (MAC) and 4 (network address) are not human-readable port names
      const subtype = asInt(remPortSubtypes.get(key), 0);
      const portId = subtype === 3 || subtype === 4 ? '' : printable(remPortIds.get(key));
      const remotePort = portId || printable(remPortDescs.get(key));
      const remoteName = shortHostName(printable(remNames.get(key)));
      if (!remoteName && !remotePort) continue;
      result.push({
        ifIndex: local.ifIndex,
        localPort: local.name,
        remoteName,
        remotePort,
        remoteIp: ipByRemote.get(`${localPortNum}.${remIndex}`) ?? null,
        protocol: 'lldp',
        bundle: null,
      });
    }
  }

  if (result.length === 0) {
    const [deviceIds, devicePorts, addresses] = await Promise.all([
      session.tryWalk(CDP.cdpCacheDeviceId),
      session.tryWalk(CDP.cdpCacheDevicePort),
      session.tryWalk(CDP.cdpCacheAddress),
    ]);
    for (const [key, idValue] of deviceIds) {
      const ifIndex = Number(key.split('.')[0]);
      const local = byIfIndex.get(ifIndex);
      if (!local) continue;
      result.push({
        ifIndex,
        localPort: local.name,
        remoteName: shortHostName(printable(idValue)),
        remotePort: printable(devicePorts.get(key)),
        remoteIp: ipv4From(addresses.get(key)),
        protocol: 'cdp',
        bundle: null,
      });
    }
  }

  if (result.length === 0) missing.push('neighbors');

  // Which of these ports are really bundled? Only needed when one device shows up more than once.
  if (result.length > 1) {
    const bundles = await readBundles(session, interfaces);
    for (const neighbor of result) neighbor.bundle = bundles.get(neighbor.ifIndex) ?? null;
  }
  return result;
};

/**
 * Member port ifIndex -> name of its Port-channel. ifStackTable lists "higher.lower" pairs; a pair
 * whose higher layer is an aggregate interface and whose lower layer is a physical port is a
 * bundle member. Read-only (GET/WALK). An agent without the table gives an empty map, and then
 * every cable is drawn on its own rather than guessed to be a bundle.
 */
const readBundles = async (session: SnmpSession, interfaces: PolledInterface[]): Promise<Map<number, string>> => {
  const byIfIndex = new Map(interfaces.map(i => [i.ifIndex, i]));
  const stack = await session.tryWalk(IF_MIB.ifStackStatus);
  const bundles = new Map<number, string>();
  for (const key of stack.keys()) {
    const [higher, lower] = key.split('.').map(Number);
    if (!higher || !lower) continue;
    const aggregate = byIfIndex.get(higher);
    const member = byIfIndex.get(lower);
    if (!aggregate || !member || !member.isPhysical || aggregate.isPhysical) continue;
    if (aggregate.ifType === LAG_IF_TYPE || AGGREGATE_IF_NAME.test(aggregate.name)) {
      bundles.set(member.ifIndex, aggregate.name);
    }
  }
  return bundles;
};

// ---------------------------------------------------------------- VLANs

/** Cisco ifName "Vl305", ifDescr "Vlan305"; other vendors "vlan.305", "VLAN 305" */
const SVI_NAME = /^(?:vlan|vl)[\s._-]*(\d{1,4})$/i;

const prefixLength = (mask: string): number =>
  mask
    .split('.')
    .map(Number)
    .reduce((bits, octet) => bits + (Number.isInteger(octet) ? octet.toString(2).replace(/0/g, '').length : 0), 0);

const networkOf = (ip: string, mask: string): string => {
  const a = ip.split('.').map(Number);
  const m = mask.split('.').map(Number);
  return a.map((octet, i) => octet & (m[i] ?? 0)).join('.');
};

/**
 * The device's SVI addresses from IP-MIB ipAddrTable, matched to "Vlan<N>" interfaces.
 * A device with an addressed SVI for VLAN N is that VLAN's gateway. The first address
 * wins when an SVI has secondaries.
 */
const readSvis = async (session: SnmpSession, interfaces: PolledInterface[]): Promise<PolledSvi[]> => {
  const vlanByIfIndex = new Map<number, number>();
  for (const iface of interfaces) {
    const match = SVI_NAME.exec(iface.name.trim()) ?? SVI_NAME.exec(iface.description.trim());
    const vlanId = match ? Number(match[1]) : NaN;
    if (vlanId >= 1 && vlanId <= 4094) vlanByIfIndex.set(iface.ifIndex, vlanId);
  }
  if (vlanByIfIndex.size === 0) return [];

  const [ifIndexes, masks] = await Promise.all([
    session.tryWalk(IP_MIB.ipAdEntIfIndex),
    session.tryWalk(IP_MIB.ipAdEntNetMask),
  ]);
  const svis = new Map<number, PolledSvi>();
  for (const [ip, ifIndexValue] of ifIndexes) {
    const vlanId = vlanByIfIndex.get(asInt(ifIndexValue, -1));
    if (vlanId === undefined || svis.has(vlanId) || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) continue;
    const mask = asString(masks.get(ip), '');
    const subnet = /^\d+\.\d+\.\d+\.\d+$/.test(mask) ? `${networkOf(ip, mask)}/${prefixLength(mask)}` : '';
    svis.set(vlanId, { vlanId, ip, subnet });
  }
  return [...svis.values()].sort((a, b) => a.vlanId - b.vlanId);
};

const readVlans = async (session: SnmpSession, vendor: Vendor): Promise<PolledVlan[]> => {
  const vlans = new Map<number, string>();

  if (vendor === 'cisco') {
    const [names, states] = await Promise.all([
      session.tryWalk(CISCO.vtpVlanName),
      session.tryWalk(CISCO.vtpVlanState),
    ]);
    for (const [index, nameValue] of names) {
      // index is managementDomainIndex.vlanId
      const vlanId = Number(index.split('.').pop());
      if (!Number.isFinite(vlanId) || vlanId <= 0 || vlanId > 4094) continue;
      // 1002-1005 are the fixed FDDI / Token Ring VLANs every Catalyst reports; they cannot
      // carry Ethernet ports or be deleted, so listing them on the VLAN page is noise
      if (vlanId >= 1002 && vlanId <= 1005) continue;
      const operational = states.size === 0 || asInt(states.get(index), 1) === 1;
      if (!operational) continue;
      vlans.set(vlanId, asString(nameValue, `VLAN${vlanId}`));
    }
  }

  if (vlans.size === 0) {
    const names = await session.tryWalk(Q_BRIDGE.dot1qVlanStaticName);
    for (const [index, nameValue] of names) {
      const vlanId = Number(index);
      if (!Number.isFinite(vlanId) || vlanId <= 0 || vlanId > 4094) continue;
      vlans.set(vlanId, asString(nameValue, `VLAN${vlanId}`));
    }
  }

  return [...vlans.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.id - b.id);
};

// ---------------------------------------------------------------- public API

/**
 * Read everything the dashboard needs from one device in a single SNMP session.
 *
 * Never throws: an unreachable or misconfigured device comes back as
 * `{ reachable: false, error }` so the poller can mark it offline and move on.
 */
export const pollDevice = async (target: SnmpTarget, options: { withPorts?: boolean } = {}): Promise<PollResult> => {
  const started = Date.now();
  try {
    return await withSnmp(target, async session => {
      // The system group doubles as the reachability probe: if this times out the
      // device is down (or the community/credentials are wrong) and nothing else matters.
      const system = await session.get([
        SYSTEM.sysDescr,
        SYSTEM.sysObjectID,
        SYSTEM.sysUpTime,
        SYSTEM.sysName,
        SYSTEM.sysLocation,
      ]);
      const responseMs = Date.now() - started;

      if (system.size === 0) {
        throw new SnmpError('Device answered but returned no values for the SNMP system group');
      }

      const sysDescr = asString(system.get(SYSTEM.sysDescr));
      const sysObjectID = asString(system.get(SYSTEM.sysObjectID));
      const uptimeTicks = asInt(system.get(SYSTEM.sysUpTime), 0);
      const vendor = detectVendor(sysObjectID, sysDescr);
      const missing: string[] = [];

      const [identity, cpu, ram, temp] = await Promise.all([
        readIdentity(session, vendor, sysDescr),
        readCpu(session, vendor, missing),
        readRam(session, vendor, missing),
        readTemperature(session, vendor, missing),
      ]);

      const interfaces = options.withPorts === false ? [] : await readInterfaces(session, vendor);
      const vlans = options.withPorts === false ? [] : await readVlans(session, vendor);
      const svis = options.withPorts === false ? [] : await readSvis(session, interfaces);
      const neighbors = options.withPorts === false ? [] : await readNeighbors(session, interfaces, missing);

      // Device MAC: the first physical interface that reports one
      const mac = interfaces.find(i => i.isPhysical && i.mac)?.mac ?? '';

      return {
        reachable: true,
        responseMs,
        sysName: asString(system.get(SYSTEM.sysName)),
        sysDescr,
        sysObjectID,
        sysLocation: asString(system.get(SYSTEM.sysLocation)),
        uptimeTicks,
        uptime: formatUptimeFromTimeticks(uptimeTicks),
        vendor,
        vendorLabel: VENDOR_LABEL[vendor],
        model: identity.model,
        firmware: identity.firmware,
        serial: identity.serial,
        mac,
        cpu,
        ram,
        temp: missing.includes('temp') ? null : temp,
        interfaces,
        vlans,
        svis,
        neighbors,
        missing,
      } satisfies PollSuccess;
    });
  } catch (error) {
    const message =
      error instanceof SnmpError || error instanceof Error ? error.message : 'Unknown SNMP failure';
    return {
      reachable: false,
      // Translate net-snmp's bare "Request timed out" into something actionable
      error: /timed out/i.test(message)
        ? `No SNMP reply from ${target.host}:${target.port} within ${target.timeoutMs ?? env.snmp.timeoutMs} ms ` +
          '(device down, UDP blocked, or wrong community/credentials)'
        : message,
      responseMs: Date.now() - started,
    };
  }
};
