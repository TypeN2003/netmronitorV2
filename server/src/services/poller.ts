import type { Device, Port, Settings, Prisma } from '@prisma/client';
import { prisma } from '../prisma.js';
import { env } from '../env.js';
import { nowTimestamp, parseTimestamp } from '../utils/time.js';
import { pollDevice, type PolledInterface, type PolledNeighbor, type PollResult } from '../snmp/collector.js';
import { targetFromDevice } from '../snmp/target.js';
import { getSettings } from './settings.js';
import { events } from './events.js';
import { writeLog, writeLogs, pruneLogs, type LogInput } from './logs.js';
import { ALERT_CATEGORY, autoResolveAlerts, raiseAlert } from './alerts.js';
import { syncDiscoveredLinks, type ResolvedNeighbor } from './topology.js';
import { pollAccessPoints } from './ap-poller.js';
import { persistDiscoveredVlans, vlanRowResolver } from './vlan-owners.js';
import { ping, type PingResult } from '../utils/ping.js';
import { probeInternet, applyInternetResult } from './internet-check.js';

export interface PollCycleSummary {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  polled: number;
  reachable: number;
  failed: number;
  skipped: number;
  devices: Array<{ id: string; name: string; ip: string; ok: boolean; error?: string; responseMs: number }>;
}

// ---------------------------------------------------------------- small helpers

/** Run `tasks` with at most `limit` in flight, so a 200-device site does not open 200 sockets. */
const mapLimit = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
};

/**
 * Turn two counter readings into a rate.
 *
 * Returns 0 when the counter went backwards (device reboot or 64-bit wrap) rather
 * than reporting an absurd spike.
 */
const rateMbps = (
  current: bigint | null,
  previous: bigint | null | undefined,
  elapsedSeconds: number
): number => {
  if (current === null || previous === null || previous === undefined) return 0;
  if (elapsedSeconds <= 0) return 0;
  const delta = current - previous;
  if (delta < 0n) return 0;
  const bits = Number(delta) * 8;
  const mbps = bits / elapsedSeconds / 1_000_000;
  if (!Number.isFinite(mbps) || mbps < 0) return 0;
  return Math.round(mbps * 100) / 100;
};

const counterDelta = (current: bigint, previous: bigint | null | undefined): number => {
  if (previous === null || previous === undefined) return 0;
  const delta = current - previous;
  return delta < 0n ? 0 : Number(delta);
};

/**
 * Device-level status, using the same thresholds the Dashboard cards count against.
 * Warning = CPU or Memory over its limit (ทก. 2.3.2.1); temperature only raises an alert.
 */
const statusFor = (cpu: number, ram: number, settings: Settings): 'online' | 'warning' =>
  cpu >= settings.cpuThreshold || ram >= settings.ramThreshold ? 'warning' : 'online';

/**
 * Why a device has the status it has, from the two probes of one cycle
 * (ICMP = ทก. 2.4.2.2, SNMP = ทก. 2.4.2.1):
 *
 *   ping  SNMP   status              reason
 *   no    no     offline             icmp_timeout
 *   yes   no     warning             snmp_silent   (the box is up, the agent is not)
 *   yes   yes    online / warning    ok / thresholds
 *   no    yes    online / warning    icmp_blocked / thresholds (a firewall drops echo)
 *
 * Mirrors DeviceStatusReason in src/types/index.ts.
 */
export type DeviceStatusReason = 'ok' | 'thresholds' | 'icmp_timeout' | 'snmp_silent' | 'icmp_blocked';

/**
 * Port state for the Ports page colour coding:
 * grey = not plugged in, red = faulty, orange = minor errors, green = up.
 */
const portStateFor = (
  iface: PolledInterface,
  fcsDelta: number,
  errorDelta: number
): { status: string; fault: string | null } => {
  if (iface.errDisabled) return { status: 'error', fault: 'errdisable' };
  if (!iface.adminUp) return { status: 'down', fault: null };
  if (!iface.operUp) return { status: 'down', fault: null };
  if (fcsDelta > 0) return { status: 'error', fault: 'crc' };
  if (errorDelta > 0) return { status: 'warning', fault: null };
  return { status: 'up', fault: null };
};

/**
 * Whether a stored port row had carrier. "error" covers both a link that is up with CRC
 * errors and an err-disabled port, which has no link at all. Counting err-disabled as up
 * logged "port down" again on every cycle and inflated portsUp.
 */
const hadLink = (port: { status: string; fault: string | null }): boolean =>
  port.status === 'up' || port.status === 'warning' || (port.status === 'error' && port.fault !== 'errdisable');

// ---------------------------------------------------------------- per-device persistence

interface PortRate {
  name: string;
  speedMbps: number;
  inMbps: number;
  outMbps: number;
}

const persistPorts = async (
  device: Device,
  interfaces: PolledInterface[],
  existingPorts: Port[],
  pollTimestamp: string,
  neighbors: Map<number, { name: string; port: string; deviceName: string | null }>
): Promise<{
  portsTotal: number;
  portsUp: number;
  trafficInMbps: number;
  trafficOutMbps: number;
  rates: PortRate[];
}> => {
  const physical = interfaces.filter(i => i.isPhysical);
  const byIfIndex = new Map(existingPorts.map(p => [p.ifIndex, p]));

  // Keep the human-facing port number stable across polls: existing ports keep theirs,
  // new ones are appended in ifIndex order.
  let nextPortId = existingPorts.reduce((max, p) => Math.max(max, p.portId), 0);

  let trafficIn = 0;
  let trafficOut = 0;
  let portsUp = 0;

  // VLAN numbers repeat across buildings: this device's own row wins, then any row with the number
  const vlanNameById = new Map<number, string>();
  for (const v of await prisma.vlan.findMany({ select: { vlanId: true, deviceId: true, name: true } })) {
    if (!vlanNameById.has(v.vlanId) || v.deviceId === device.id) vlanNameById.set(v.vlanId, v.name);
  }

  const operations: Prisma.PrismaPromise<unknown>[] = [];
  const rates: PortRate[] = [];

  for (const iface of physical) {
    const previous = byIfIndex.get(iface.ifIndex);
    const elapsedSeconds = previous?.lastPolledAt
      ? Math.max(1, (parseTimestamp(pollTimestamp) - parseTimestamp(previous.lastPolledAt)) / 1000)
      : 0;

    const inMbps = rateMbps(iface.inOctets, previous?.lastInOctets ?? null, elapsedSeconds);
    const outMbps = rateMbps(iface.outOctets, previous?.lastOutOctets ?? null, elapsedSeconds);
    const fcsDelta = counterDelta(iface.fcsErrors, previous?.lastFcsErrors);
    const errorDelta = counterDelta(iface.errorTotal, previous?.lastErrorTotal);
    const { status, fault } = portStateFor(iface, fcsDelta, errorDelta);

    if (hadLink({ status, fault })) portsUp += 1;
    trafficIn += inMbps;
    trafficOut += outMbps;
    if (elapsedSeconds > 0) rates.push({ name: iface.name, speedMbps: iface.speedMbps, inMbps, outMbps });

    const neighbor = neighbors.get(iface.ifIndex);
    const portId = previous?.portId ?? ++nextPortId;
    const data = {
      portId,
      name: iface.name,
      status,
      fault,
      speed: iface.speedLabel,
      duplex: iface.duplex,
      vlan: iface.vlan,
      vlanName: vlanNameById.get(iface.vlan) ?? `VLAN${iface.vlan}`,
      poeWatts: iface.poeWatts,
      poeStatus: iface.poeStatus,
      inTrafficMbps: inMbps,
      outTrafficMbps: outMbps,
      errorDiscards: errorDelta,
      connectedMac: iface.connectedMac,
      // LLDP/CDP is authoritative for what is plugged in; null clears a neighbour that left
      neighborName: neighbor?.name ?? null,
      neighborPort: neighbor?.port ?? null,
      connectedDevice: neighbor ? neighbor.deviceName ?? neighbor.name : null,
      adminUp: iface.adminUp,
      portType: iface.portType,
      lastInOctets: iface.inOctets,
      lastOutOctets: iface.outOctets,
      lastErrorTotal: iface.errorTotal,
      lastFcsErrors: iface.fcsErrors,
      lastPolledAt: pollTimestamp,
    };

    operations.push(
      prisma.port.upsert({
        where: { deviceId_ifIndex: { deviceId: device.id, ifIndex: iface.ifIndex } },
        create: { deviceId: device.id, ifIndex: iface.ifIndex, ...data },
        update: data,
      })
    );
  }

  // One transaction per device: ~28 parallel upserts per device
  // times several devices polled at once ran Prisma out of connections ("Socket timeout")
  await prisma.$transaction(operations);

  // Interfaces that disappeared (module pulled, stack member removed) should not linger
  const seen = new Set(physical.map(i => i.ifIndex));
  const stale = existingPorts.filter(p => !seen.has(p.ifIndex)).map(p => p.id);
  if (stale.length > 0) await prisma.port.deleteMany({ where: { id: { in: stale } } });

  return {
    portsTotal: physical.length,
    portsUp,
    trafficInMbps: Math.round(trafficIn * 100) / 100,
    trafficOutMbps: Math.round(trafficOut * 100) / 100,
    rates,
  };
};

/**
 * Match LLDP/CDP neighbours to devices we already monitor: management IP first,
 * then the neighbour's host name against our device names (case-insensitive).
 */
const resolveNeighbors = async (
  neighbors: PolledNeighbor[]
): Promise<Array<PolledNeighbor & { device: { id: string; name: string } | null }>> => {
  if (neighbors.length === 0) return [];
  const devices = await prisma.device.findMany({ select: { id: true, name: true, ip: true } });
  const byIp = new Map(devices.map(d => [d.ip, d]));
  const byName = new Map(devices.map(d => [d.name.toLowerCase(), d]));
  return neighbors.map(n => {
    const match = (n.remoteIp && byIp.get(n.remoteIp)) || byName.get(n.remoteName.toLowerCase()) || null;
    return { ...n, device: match ? { id: match.id, name: match.name } : null };
  });
};

/** Recompute the per-VLAN rollups the VLAN page shows, from the live port rows. */
const refreshVlanRollups = async (settings: Settings): Promise<void> => {
  // Ports of a device that did not answer SNMP this cycle keep their last-read status
  // (see applyResult), which is not live: leave them out of the active-port count.
  const ports = await prisma.port.findMany({
    where: {
      device: {
        status: { not: 'offline' },
        // isSet:false too: on MongoDB `null` does not match a field that was never written
        OR: [
          { statusReason: null },
          { statusReason: { isSet: false } },
          { statusReason: { notIn: ['icmp_timeout', 'snmp_silent'] } },
        ],
      },
    },
    select: { deviceId: true, vlan: true, status: true, fault: true, inTrafficMbps: true, outTrafficMbps: true },
  });

  const vlans = await prisma.vlan.findMany({
    select: { id: true, vlanId: true, deviceId: true, name: true, subnet: true, device: { select: { name: true } } },
  });
  // A VLAN number is a different network on each gateway switch: every port counts toward
  // the row its own switch routes through (vlan-owners.ts)
  const rowFor = await vlanRowResolver(vlans);

  // Which switches carry each row, offline ones included (the VLAN page lists them)
  const members = new Map<string, Set<string>>();
  for (const port of await prisma.port.findMany({ select: { deviceId: true, vlan: true } })) {
    const rowId = rowFor(port.deviceId, port.vlan);
    if (!rowId) continue;
    if (!members.has(rowId)) members.set(rowId, new Set());
    members.get(rowId)!.add(port.deviceId);
  }

  const stats = new Map<string, { active: number; traffic: number }>();
  for (const port of ports) {
    const rowId = rowFor(port.deviceId, port.vlan);
    if (!rowId) continue;
    const entry = stats.get(rowId) ?? { active: 0, traffic: 0 };
    if (hadLink(port)) entry.active += 1;
    entry.traffic += port.inTrafficMbps + port.outTrafficMbps;
    stats.set(rowId, entry);
  }

  // ทก. 2.3.11.1.4: VLAN traffic over the limit. 0 disables the check.
  const limit = settings.vlanTrafficThresholdMbps;
  for (const vlan of vlans) {
    const traffic = Math.round((stats.get(vlan.id)?.traffic ?? 0) * 100) / 100;
    const where = vlan.device ? ` @ ${vlan.device.name}` : '';
    const deviceName = `VLAN ${vlan.vlanId} (${vlan.name})${where}`;
    if (limit > 0 && traffic > limit) {
      await raiseAlert({
        deviceName,
        deviceIp: vlan.subnet,
        severity: traffic > limit * 1.5 ? 'critical' : 'warning',
        category: ALERT_CATEGORY.traffic,
        message: `VLAN ${vlan.vlanId}${where} carries ${traffic} Mbps, over the ${limit} Mbps threshold.`,
        messageTh: `ทราฟฟิกใน VLAN ${vlan.vlanId}${where} อยู่ที่ ${traffic} Mbps เกินเกณฑ์ ${limit} Mbps`,
      });
    } else {
      await autoResolveAlerts(deviceName, ALERT_CATEGORY.traffic, `Back under the VLAN threshold (${traffic} Mbps)`);
      // An alert opened before this row had a gateway switch carries the name without "@ switch"
      // (unless a no-gateway row with the same number still uses that name)
      if (where && !vlans.some(o => o.vlanId === vlan.vlanId && !o.deviceId)) {
        await autoResolveAlerts(`VLAN ${vlan.vlanId} (${vlan.name})`, ALERT_CATEGORY.traffic, `Back under the VLAN threshold (${traffic} Mbps)`);
      }
    }
  }

  await Promise.all(
    vlans.map(vlan => {
      const entry = stats.get(vlan.id) ?? { active: 0, traffic: 0 };
      return prisma.vlan.update({
        where: { id: vlan.id },
        data: {
          activePorts: entry.active,
          trafficRateMbps: Math.round(entry.traffic * 100) / 100,
          memberDeviceIds: [...(members.get(vlan.id) ?? [])].sort(),
        },
      });
    })
  );
};

/** Topology nodes bound to a device follow its live status, so the map colours match. */
const syncTopologyStatus = async (): Promise<void> => {
  const nodes = await prisma.topologyNode.findMany({
    where: { deviceId: { not: null } },
    select: { id: true, status: true, deviceId: true },
  });
  if (nodes.length === 0) return;

  const devices = await prisma.device.findMany({ select: { id: true, status: true } });
  const statusById = new Map(devices.map(d => [d.id, d.status]));

  await Promise.all(
    nodes
      .filter(node => node.deviceId && statusById.get(node.deviceId) !== node.status)
      .map(node =>
        prisma.topologyNode.update({
          where: { id: node.id },
          data: { status: statusById.get(node.deviceId as string) ?? 'offline' },
        })
      )
  );

  // A link is only up when both ends are up
  const links = await prisma.topologyLink.findMany();
  const allNodes = await prisma.topologyNode.findMany({ select: { id: true, status: true } });
  const nodeStatus = new Map(allNodes.map(n => [n.id, n.status]));
  await Promise.all(
    links.map(link => {
      const source = nodeStatus.get(link.source);
      const target = nodeStatus.get(link.target);
      const next =
        source === 'offline' || target === 'offline'
          ? 'down'
          : source === 'warning' || target === 'warning'
            ? 'degraded'
            : 'up';
      if (next === link.status) return Promise.resolve();
      return prisma.topologyLink.update({ where: { id: link.id }, data: { status: next } });
    })
  );
};

/**
 * Compare interface names the way a person reads them: "GigabitEthernet1/0/48" from SNMP and
 * "Gi1/0/48" typed on the Topology page are the same port.
 */
const portKey = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/^hundredgig(abit)?e(thernet)?/, 'hu')
    .replace(/^fortygig(abit)?e(thernet)?/, 'fo')
    .replace(/^twentyfivegig(abit)?e(thernet)?/, 'twe')
    .replace(/^tengig(abit)?e(thernet)?/, 'te')
    .replace(/^gigabitethernet/, 'gi')
    .replace(/^fastethernet/, 'fa')
    .replace(/^ethernet/, 'eth')
    .replace(/\s+/g, '');

/** Interface names (portKey) this device has at either end of a Topology link. */
const linkedPortNames = async (deviceId: string): Promise<Set<string>> => {
  const node = await prisma.topologyNode.findFirst({ where: { deviceId }, select: { id: true } });
  if (!node) return new Set();
  const links = await prisma.topologyLink.findMany({
    where: { OR: [{ source: node.id }, { target: node.id }] },
  });
  const names = new Set<string>();
  for (const link of links) {
    const name = link.source === node.id ? link.sourcePort : link.targetPort;
    // An EtherChannel link lists every member: "Gi3/41,Gi3/43"
    for (const part of (name ?? '').split(',')) if (part.trim()) names.add(portKey(part));
  }
  return names;
};

// ---------------------------------------------------------------- one device

/**
 * Devices that were snmp_silent and then lost ping for one cycle. A second miss in a
 * row raises Device Unreachable (flap guard). Kept in memory on purpose: it needs no
 * schema change, and the only cost of a restart between the two misses is that this
 * one episode does not page (the device still shows Offline / icmp_timeout).
 */
const pendingUnreachable = new Map<string, number>();

/**
 * Set while NetMonitor cannot reach any device (ทก. 2.3.11).
 *
 * When every device fails ping and SNMP in one cycle, the cause is almost always on
 * NetMonitor's side: its NIC went down, its IP changed (seen on the lab on 2026-12-09,
 * 7 Critical alerts at once), or the core switch it sits behind died. Paging once per
 * device says the same thing N times and buries the cause, so:
 *  - one Critical "Monitoring Path Lost" alert is raised instead,
 *  - device / AP statuses are still stored as Offline (the screen stays truthful),
 *  - each device whose own alert was held back is remembered here, and alerted on its
 *    own if it is still down in the cycle where contact returns (raiseHeldBackAlerts),
 *    so a real outage that happened meanwhile is not lost.
 * In memory, like pendingUnreachable: a restart during an outage starts fresh.
 */
let monitoringLost: { since: string; devices: Set<string>; aps: Set<string>; ended: boolean } | null = null;

const MONITORING_HOST = 'NetMonitor-Core';

const updateMonitoringPath = async (
  probes: Array<{ result: PollResult; icmp: PingResult }>,
  at: string
): Promise<void> => {
  // Two devices minimum: with one, "all failed" is just that device being down
  const allFailed = probes.length >= 2 && probes.every(p => !p.icmp.alive && !p.result.reachable);

  if (allFailed && !monitoringLost) {
    monitoringLost = { since: at, devices: new Set(), aps: new Set(), ended: false };
    await raiseAlert({
      deviceName: MONITORING_HOST,
      deviceIp: '-',
      severity: 'critical',
      category: ALERT_CATEGORY.monitoringLost,
      message:
        `NetMonitor reached none of its ${probes.length} devices (ping and SNMP) in the same cycle. ` +
        `Its own network link, its IP address, or the switch it connects through is the likely cause. ` +
        `Per-device alerts are held back until contact returns.`,
      messageTh:
        `NetMonitor ติดต่ออุปกรณ์ไม่ได้ทั้ง ${probes.length} ตัวในรอบเดียวกัน (ทั้ง Ping และ SNMP) ` +
        `สาเหตุน่าจะอยู่ที่การ์ดเครือข่าย/IP ของเครื่อง NetMonitor หรือสวิตช์ที่เครื่องต่ออยู่ ` +
        `ระบบจะยังไม่แจ้งรายอุปกรณ์จนกว่าจะติดต่อได้อีกครั้ง`,
    });
    await writeLog({
      severity: 'Critical',
      host: MONITORING_HOST,
      ip: '-',
      tag: '%NETMON-2-MONITORING_LOST',
      message: `No device answered ping or SNMP this cycle (${probes.length} polled); per-device alerts held back`,
    });
  } else if (!allFailed && monitoringLost) {
    monitoringLost.ended = true;
  }
};

/** Contact is back: close the single alert, then alert anything that is still down. */
const raiseHeldBackAlerts = async (): Promise<void> => {
  if (!monitoringLost?.ended) return;
  const { since, devices, aps } = monitoringLost;
  monitoringLost = null;

  await autoResolveAlerts(MONITORING_HOST, ALERT_CATEGORY.monitoringLost, `Devices answering again (lost since ${since})`);

  const stillDown = await prisma.device.findMany({
    where: { id: { in: [...devices] }, status: 'offline' },
    select: { name: true, ip: true },
  });
  for (const device of stillDown) {
    await raiseUnreachable(device, `no echo reply (still down when NetMonitor regained contact, lost since ${since})`, undefined);
  }

  const apsDown = await prisma.accessPoint.findMany({
    where: { id: { in: [...aps] }, status: 'offline' },
    select: { name: true, ip: true },
  });
  for (const ap of apsDown) {
    await raiseAlert({
      deviceName: ap.name,
      deviceIp: ap.ip,
      severity: 'warning',
      category: ALERT_CATEGORY.apDown,
      message: `Access point still not answering ping after NetMonitor regained contact (lost since ${since})`,
      messageTh: `จุดกระจายสัญญาณ ${ap.name} ยังไม่ตอบ ping หลัง NetMonitor ติดต่อเครือข่ายได้อีกครั้ง (หลุดตั้งแต่ ${since})`,
    });
  }

  await writeLog({
    severity: 'Notice',
    host: MONITORING_HOST,
    ip: '-',
    tag: '%NETMON-5-MONITORING_RESTORED',
    message:
      `Devices answering again (lost since ${since}); ` +
      `${stillDown.length} device(s) and ${apsDown.length} AP(s) still down were alerted individually`,
  });
};

/** Critical "Device Unreachable" + its event-log line (ทก. 2.3.11.1.1). */
const raiseUnreachable = async (
  device: Pick<Device, 'name' | 'ip'>,
  pingError: string | undefined,
  snmpError: string | undefined
): Promise<void> => {
  await raiseAlert({
    deviceName: device.name,
    deviceIp: device.ip,
    severity: 'critical',
    category: ALERT_CATEGORY.unreachable,
    message: `No answer to ICMP ping or SNMP. Ping: ${pingError ?? 'timeout'}. SNMP: ${snmpError ?? 'no reply'}`,
    messageTh: `อุปกรณ์ไม่ตอบทั้ง Ping และ SNMP (Ping: ${pingError ?? 'หมดเวลา'}, SNMP: ${snmpError ?? 'ไม่ตอบ'})`,
  });
  await writeLog({
    severity: 'Critical',
    host: device.name,
    ip: device.ip,
    tag: '%NETMON-2-DEVICE_UNREACHABLE',
    message: `Device stopped answering ping and SNMP: ${pingError ?? 'timeout'} / ${snmpError ?? 'no reply'}`,
  });
};

interface ApplyOptions {
  /** See executeCycle: every device failed, so per-device Unreachable alerts are held back */
  quiet?: boolean;
  onSuppressed?: (deviceId: string) => void;
}

const applyResult = async (
  device: Device,
  result: PollResult,
  icmp: PingResult,
  pollTimestamp: string,
  settings: Settings,
  options: ApplyOptions = {}
): Promise<{ ok: boolean; error?: string; responseMs: number }> => {
  // A sub-0.05 ms echo (loopback, same LAN) would round to 0, which elsewhere means
  // "no ping"; an answered echo is never shown as 0 ms
  const pingMs = icmp.alive ? Math.max(0.1, Math.round(icmp.rttMs * 10) / 10) : 0;
  // A device that has never answered SNMP was most likely added with a typo; it should
  // not page anyone (same reasoning as Device Unreachable, see CLAUDE.md)
  const neverReached = device.lastSeen === 'Never';
  const wasSilent = device.statusReason === 'snmp_silent';

  // Any cycle that is not a ping miss ends a pending "missed once after snmp_silent"
  if (icmp.alive || result.reachable) pendingUnreachable.delete(device.id);

  if (!result.reachable) {
    // ping no / SNMP no = offline; ping yes / SNMP no = warning "snmp_silent"
    const reason: DeviceStatusReason = icmp.alive ? 'snmp_silent' : 'icmp_timeout';
    const status = icmp.alive ? 'warning' : 'offline';
    const failCount = device.failCount + 1;
    const lastError = icmp.alive
      ? `Answers ping (${pingMs} ms) but not SNMP: ${result.error}`
      : `Ping failed: ${icmp.error ?? 'no echo reply'}. SNMP failed: ${result.error}`;

    await prisma.device.update({
      where: { id: device.id },
      data: {
        status,
        statusReason: reason,
        icmpAlive: icmp.alive,
        pingMs,
        snmpMs: 0,
        // Nothing was read this cycle. The API reports statusReason so the UI can show
        // "no data" instead of these zeros.
        trafficInMbps: 0,
        trafficOutMbps: 0,
        cpu: 0,
        ram: 0,
        failCount,
        lastError,
        lastPolledAt: pollTimestamp,
        updatedAt: pollTimestamp,
      },
    });

    // Nothing was read, so no rate can be computed: zero the per-port rates so VLAN and
    // top-port totals do not keep counting old traffic. Port *status* is left as the last
    // value actually read over SNMP. Writing "down" here would make the cycle where SNMP
    // comes back see every port as down -> up (a burst of fake %NETMON-5-PORT_UP entries)
    // and lose a real link-down that happened meanwhile (wasUp = false, no Port Down
    // alert). lastPolledAt on the port stays old, which is how the UI can tell it is stale;
    // refreshVlanRollups() skips ports of devices that did not answer SNMP.
    await prisma.port.updateMany({
      where: { deviceId: device.id },
      data: { inTrafficMbps: 0, outTrafficMbps: 0 },
    });

    if (reason === 'icmp_timeout') {
      // Alert on the transition into offline, not on every cycle while it stays down.
      //  - never answered SNMP (lastSeen "Never"): probably a typo when it was added, no alert
      //  - from online / thresholds: alert on the first miss
      //  - from snmp_silent: ping was the only sign of life, and one lost echo is not
      //    enough to page anyone; alert when ping is lost on 2 cycles in a row.
      //    The first miss is remembered in pendingUnreachable (in memory, see below).
      // An open "SNMP Not Responding" alert stays open: SNMP is still silent, and
      // resolving it here would send a misleading "back to normal" message.
      let shouldAlert = false;
      if (!neverReached) {
        if (wasSilent) {
          pendingUnreachable.set(device.id, 1);
          await writeLog({
            severity: 'Warning',
            host: device.name,
            ip: device.ip,
            tag: '%NETMON-4-ICMP_MISS',
            message: `Ping lost once while SNMP is silent (${icmp.error ?? 'timeout'}); Device Unreachable is raised if the next cycle misses too`,
          });
        } else if (device.status !== 'offline') {
          shouldAlert = true;
        } else if (pendingUnreachable.has(device.id)) {
          pendingUnreachable.delete(device.id);
          shouldAlert = true;
        }
      }
      if (shouldAlert && options.quiet) {
        // NetMonitor lost every device at once: covered by the single "Monitoring Path Lost"
        // alert. Remembered so it is alerted on its own if still down when contact returns.
        options.onSuppressed?.(device.id);
      } else if (shouldAlert) {
        await raiseUnreachable(device, icmp.error, result.error);
      }
    } else {
      // Ping answers, SNMP does not
      if (device.status === 'offline') {
        // Close "Device Unreachable" quietly: the device is not back to normal (SNMP is
        // still silent), so no "recovered" Telegram / email. An open "SNMP Not Responding"
        // stays open; the full recovery message goes out when SNMP answers again.
        await autoResolveAlerts(
          device.name,
          ALERT_CATEGORY.unreachable,
          `Device answers ping again (${pingMs} ms), SNMP still silent`,
          undefined,
          { notify: false }
        );
      }
      if (!wasSilent) {
        if (!neverReached) {
          await raiseAlert({
            deviceName: device.name,
            deviceIp: device.ip,
            severity: 'warning',
            category: ALERT_CATEGORY.snmpSilent,
            message: `Device answers ping (${pingMs} ms) but not SNMP: ${result.error}. Check the SNMP agent, community / v3 credentials and ACL.`,
            messageTh: `อุปกรณ์ตอบ Ping (${pingMs} ms) แต่ SNMP ไม่ตอบ: ${result.error} ตรวจสอบ SNMP agent, community/ข้อมูล v3 และ ACL`,
          });
        }
        await writeLog({
          severity: 'Warning',
          host: device.name,
          ip: device.ip,
          tag: '%NETMON-4-SNMP_SILENT',
          message: `Device answers ping (${pingMs} ms) but SNMP failed: ${result.error}`,
        });
      }
    }

    return { ok: false, error: lastError, responseMs: result.responseMs };
  }

  const existingPorts = await prisma.port.findMany({ where: { deviceId: device.id } });
  await persistDiscoveredVlans(device, result.vlans, result.svis);

  const neighbors = await resolveNeighbors(result.neighbors);
  const neighborByIf = new Map(
    neighbors.map(n => [n.ifIndex, { name: n.remoteName, port: n.remotePort, deviceName: n.device?.name ?? null }])
  );
  const portStats = await persistPorts(device, result.interfaces, existingPorts, pollTimestamp, neighborByIf);

  const speedByIf = new Map(result.interfaces.map(i => [i.ifIndex, i.speedMbps]));
  await syncDiscoveredLinks(
    device.id,
    neighbors
      .filter(n => n.device)
      .map<ResolvedNeighbor>(n => ({
        localPort: n.localPort,
        remotePort: n.remotePort,
        remoteDeviceId: n.device!.id,
        speedMbps: speedByIf.get(n.ifIndex) ?? 0,
        bundle: n.bundle,
      }))
  );

  const status = statusFor(result.cpu, result.ram, settings);
  // Thresholds win the single reason field because they are what makes the status
  // Warning; a blocked ping is still visible through icmpAlive.
  const reason: DeviceStatusReason =
    status === 'warning' ? 'thresholds' : icmp.alive ? 'ok' : 'icmp_blocked';
  const snmpMs = Math.round(result.responseMs * 10) / 10;
  const logs: LogInput[] = [];

  await prisma.device.update({
    where: { id: device.id },
    data: {
      status,
      statusReason: reason,
      icmpAlive: icmp.alive,
      uptime: result.uptime,
      cpu: result.cpu,
      ram: result.ram,
      temp: result.temp,
      pingMs,
      snmpMs,
      portsTotal: portStats.portsTotal,
      portsUp: portStats.portsUp,
      trafficInMbps: portStats.trafficInMbps,
      trafficOutMbps: portStats.trafficOutMbps,
      lastSeen: pollTimestamp,
      lastPolledAt: pollTimestamp,
      failCount: 0,
      lastError: result.missing.length > 0 ? `Agent did not report: ${result.missing.join(', ')}` : null,
      // Identity fields only fill blanks — a value typed by an operator is not overwritten
      mac: device.mac || result.mac,
      vendor: device.vendor && device.vendor !== 'Unknown' ? device.vendor : result.vendorLabel,
      model: device.model || result.model,
      firmware: !device.firmware || device.firmware === '-' ? result.firmware : device.firmware,
      updatedAt: pollTimestamp,
    },
  });

  await prisma.telemetrySample.create({
    data: {
      deviceId: device.id,
      takenAt: pollTimestamp,
      takenAtMs: BigInt(parseTimestamp(pollTimestamp)),
      cpu: result.cpu,
      ram: result.ram,
      // 0 in history = no sensor; the history route leaves those out of the average
      temp: result.temp ?? 0,
      // ICMP round trip, same as Device.pingMs (0 = ping blocked this cycle)
      pingMs,
      trafficInMbps: portStats.trafficInMbps,
      trafficOutMbps: portStats.trafficOutMbps,
      status,
    },
  });

  // Came back from offline, or SNMP answers again after ping-only cycles.
  // Both categories are resolved either way: a device can hold an open "SNMP Not
  // Responding" from before it went fully offline.
  if (device.status === 'offline' || wasSilent) {
    await autoResolveAlerts(
      device.name,
      ALERT_CATEGORY.unreachable,
      `Device answered SNMP again (uptime ${result.uptime})`
    );
    await autoResolveAlerts(
      device.name,
      ALERT_CATEGORY.snmpSilent,
      `Device answered SNMP again (uptime ${result.uptime})`
    );
    logs.push({
      severity: 'Notice',
      host: device.name,
      ip: device.ip,
      tag: '%NETMON-5-DEVICE_RECOVERED',
      message: `Device answering SNMP again after ${device.failCount} failed poll(s), uptime ${result.uptime}`,
    });
  } else if ((device.statusReason !== null && device.statusReason !== reason) || device.status !== status) {
    // Every other status change still goes to the Event Log (online <-> warning,
    // ping starting / stopping to answer). No alert for icmp_blocked: it is only a label.
    logs.push({
      severity: reason === 'ok' ? 'Notice' : 'Warning',
      host: device.name,
      ip: device.ip,
      tag: '%NETMON-5-STATUS_CHANGE',
      message:
        `Status ${device.status}${device.statusReason ? ` (${device.statusReason})` : ''} -> ${status} (${reason})` +
        (reason === 'icmp_blocked' ? `: SNMP answers but ping does not (${icmp.error ?? 'timeout'})` : ''),
    });
  }

  // Resource thresholds, from the Settings page (ทก. 2.3.11.1.3)
  const reasons = [
    result.cpu >= settings.cpuThreshold && `CPU ${result.cpu}% (threshold ${settings.cpuThreshold}%)`,
    result.ram >= settings.ramThreshold && `Memory ${result.ram}% (threshold ${settings.ramThreshold}%)`,
  ].filter(Boolean) as string[];

  if (reasons.length > 0) {
    const created = await raiseAlert({
      deviceName: device.name,
      deviceIp: device.ip,
      severity: result.cpu >= 95 || result.ram >= 95 ? 'critical' : 'warning',
      category: ALERT_CATEGORY.resource,
      message: `Resource usage exceeded threshold: ${reasons.join(', ')}.`,
      messageTh: `การใช้ทรัพยากรเกินเกณฑ์: ${reasons.join(', ').replace(/threshold/g, 'เกณฑ์')}`,
    });
    if (created) {
      logs.push({
        severity: 'Warning',
        host: device.name,
        ip: device.ip,
        tag: '%NETMON-4-THRESHOLD',
        message: `Threshold exceeded: ${reasons.join(', ')}`,
      });
    }
  } else {
    await autoResolveAlerts(
      device.name,
      ALERT_CATEGORY.resource,
      `Back under thresholds (CPU ${result.cpu}%, RAM ${result.ram}%)`
    );
  }

  // Temperature (only when the device actually has a sensor we can read)
  if (result.temp !== null) {
    if (result.temp >= settings.tempThreshold) {
      const created = await raiseAlert({
        deviceName: device.name,
        deviceIp: device.ip,
        // 20 °C of headroom before Critical (user choice 2026-12-17): at a 70 °C limit, 70-89 °C
        // is Warning and 90 °C or more is Critical
        severity: result.temp >= settings.tempThreshold + 20 ? 'critical' : 'warning',
        category: ALERT_CATEGORY.temperature,
        message: `Temperature ${result.temp}°C exceeded the ${settings.tempThreshold}°C threshold.`,
        messageTh: `อุณหภูมิ ${result.temp}°C เกินเกณฑ์ ${settings.tempThreshold}°C`,
      });
      if (created) {
        logs.push({
          facility: 'ENVMON',
          severity: 'Warning',
          host: device.name,
          ip: device.ip,
          tag: '%ENVMON-4-TEMP_HIGH',
          message: `Temperature ${result.temp}°C, threshold ${settings.tempThreshold}°C`,
        });
      }
    } else {
      await autoResolveAlerts(
        device.name,
        ALERT_CATEGORY.temperature,
        `Temperature back to ${result.temp}°C (threshold ${settings.tempThreshold}°C)`
      );
    }
  }

  // Per-port alerts still open on this device, so the loops below only touch the
  // database for ports that actually have something to resolve.
  const openPortAlerts = new Set(
    (
      await prisma.alert.findMany({
        where: { deviceName: device.name, subject: { not: null }, status: { not: 'resolved' } },
        select: { category: true, subject: true },
      })
    ).map(a => `${a.category}|${a.subject}`)
  );
  const hasOpen = (category: string, subject: string): boolean => openPortAlerts.has(`${category}|${subject}`);

  // Port utilisation over the limit (ทก. 2.3.11.1.4). Ports without a known speed are skipped.
  for (const rate of portStats.rates) {
    if (rate.speedMbps <= 0) continue;
    const peak = Math.max(rate.inMbps, rate.outMbps);
    const percent = Math.round((peak / rate.speedMbps) * 100);
    if (percent >= settings.portUtilThreshold) {
      await raiseAlert({
        deviceName: device.name,
        deviceIp: device.ip,
        subject: rate.name,
        severity: percent >= 95 ? 'critical' : 'warning',
        category: ALERT_CATEGORY.traffic,
        message: `${rate.name} at ${percent}% of ${rate.speedMbps} Mbps (in ${rate.inMbps} / out ${rate.outMbps} Mbps), threshold ${settings.portUtilThreshold}%.`,
        messageTh: `พอร์ต ${rate.name} ใช้งาน ${percent}% ของ ${rate.speedMbps} Mbps เกินเกณฑ์ ${settings.portUtilThreshold}%`,
      });
    } else if (hasOpen(ALERT_CATEGORY.traffic, rate.name)) {
      await autoResolveAlerts(
        device.name,
        ALERT_CATEGORY.traffic,
        `${rate.name} back to ${percent}% utilisation`,
        rate.name
      );
    }
  }

  // Ports that changed to or from up since the last cycle.
  // Every change goes to the event log; "connection ports" also raise Down / Recovery alerts
  // (ทก. 2.3.11.1.1-2). A connection port has an LLDP/CDP neighbour, sits at one end of a
  // Topology link, or was ticked as monitored. Desk ports going dark at 5 pm stay quiet.
  const linkedPorts = await linkedPortNames(device.id);
  const previous = new Map(existingPorts.map(p => [p.ifIndex, p]));
  for (const iface of result.interfaces.filter(i => i.isPhysical)) {
    const before = previous.get(iface.ifIndex);
    if (before === undefined) continue;
    const after = iface.operUp && iface.adminUp ? 'up' : 'down';
    const wasUp = hadLink(before);
    const watched =
      before.monitored ||
      Boolean(before.neighborName) ||
      neighborByIf.has(iface.ifIndex) ||
      linkedPorts.has(portKey(iface.name));

    if (watched && wasUp && after === 'down' && iface.adminUp) {
      const peer = before.neighborName
        ? ` (to ${before.neighborName}${before.neighborPort ? ` ${before.neighborPort}` : ''})`
        : '';
      await raiseAlert({
        deviceName: device.name,
        deviceIp: device.ip,
        subject: iface.name,
        severity: 'critical',
        category: ALERT_CATEGORY.portDown,
        message: `Link down on ${iface.name}${peer}: the port lost carrier (cable cut or far end down).`,
        messageTh: `พอร์ต ${iface.name}${peer} หลุดการเชื่อมต่อ (สายขาดหรืออุปกรณ์ปลายทางดับ)`,
      });
    } else if (after === 'up' && hasOpen(ALERT_CATEGORY.portDown, iface.name)) {
      // Recovery Alert: resolving sends the "back to normal" Telegram/email
      await autoResolveAlerts(device.name, ALERT_CATEGORY.portDown, `${iface.name} link is up again`, iface.name);
    } else if (!iface.adminUp && hasOpen(ALERT_CATEGORY.portDown, iface.name)) {
      // Shut down on purpose from the Ports page: not a fault any more
      await autoResolveAlerts(
        device.name,
        ALERT_CATEGORY.portDown,
        `${iface.name} was administratively shut down`,
        iface.name
      );
    }

    // Tagged %NETMON-*, not the device's own %LINK-3-UPDOWN: devices now send that one
    // themselves over syslog (ทก. 2.3.7.4). This entry is what SNMP saw at poll time, up to
    // one interval later, and must not read as a second copy of the device's message.
    if (wasUp && after === 'down') {
      logs.push({
        facility: 'NETMON',
        severity: 'Warning',
        host: device.name,
        ip: device.ip,
        tag: '%NETMON-4-PORT_DOWN',
        message: `SNMP poll found ${iface.name} down (was up at the previous poll)`,
      });
    }
    if (!wasUp && after === 'up') {
      logs.push({
        facility: 'NETMON',
        severity: 'Notice',
        host: device.name,
        ip: device.ip,
        tag: '%NETMON-5-PORT_UP',
        message: `SNMP poll found ${iface.name} up (was down at the previous poll)`,
      });
    }
  }

  await writeLogs(logs);
  return { ok: true, responseMs: result.responseMs };
};

// ---------------------------------------------------------------- cycle + scheduler

interface CycleRun {
  promise: Promise<PollCycleSummary>;
  /** undefined = full cycle (every device + APs) */
  deviceIds?: Set<string>;
}

let cycleInFlight: CycleRun | null = null;
let timer: NodeJS.Timeout | null = null;
let lastSummary: PollCycleSummary | null = null;

/**
 * Poll every enabled device once (or only `deviceIds`).
 *
 * Only one cycle runs at a time: the Refresh button and the scheduler firing at the
 * same moment must not double-poll a device, which would halve every traffic delta.
 * A request joins the running cycle when that cycle covers it (a full cycle covers
 * everything; a partial one covers the same or a superset of devices). Otherwise it
 * waits for the running cycle to finish and then runs its own, so a scheduled full
 * cycle is never answered with the summary of a one-device refresh.
 */
export const runPollCycle = async (deviceIds?: string[]): Promise<PollCycleSummary> => {
  while (cycleInFlight) {
    const current = cycleInFlight;
    const covered =
      !current.deviceIds || (deviceIds !== undefined && deviceIds.every(id => current.deviceIds!.has(id)));
    if (covered) return current.promise;
    await current.promise.catch(() => undefined);
  }

  // Claim the slot synchronously, before any await, so a second caller cannot slip in
  const run = { deviceIds: deviceIds ? new Set(deviceIds) : undefined } as CycleRun;
  cycleInFlight = run;
  run.promise = (async (): Promise<PollCycleSummary> => {
    try {
      return await executeCycle(deviceIds);
    } finally {
      // Cleared before the promise settles, so waiters that wake up see the slot free
      if (cycleInFlight === run) cycleInFlight = null;
    }
  })();
  return run.promise;
};

/** One poll cycle. Only runPollCycle() calls this, which guarantees one at a time. */
const executeCycle = async (deviceIds?: string[]): Promise<PollCycleSummary> => {
  const started = Date.now();
  const startedAt = nowTimestamp(new Date(started));
  const settings = await getSettings();

  const all = await prisma.device.findMany({
    where: deviceIds ? { id: { in: deviceIds } } : undefined,
    orderBy: { name: 'asc' },
  });
  const pollable = all.filter(d => d.pollEnabled);
  const timeoutMs = settings.pingTimeoutMs > 0 ? settings.pingTimeoutMs : env.snmp.timeoutMs;

  // Phase 1: talk to every device. One ICMP echo alongside the SNMP poll, inside the same
  // cycle: no extra loop and never more often than snmpInterval (ทก. 2.4.6)
  // The Internet check rides the same cycle (full cycles only), in parallel with the devices
  const internetProbe = deviceIds ? null : probeInternet(settings.internetTargets, timeoutMs);
  const probes = await mapLimit(pollable, env.snmp.concurrency, async device => {
    const pollTimestamp = nowTimestamp();
    const [result, icmp] = await Promise.all([
      pollDevice(targetFromDevice(device, { timeoutMs })),
      ping(device.ip, timeoutMs),
    ]);
    return { device, result, icmp, pollTimestamp };
  });

  // Every device failed ping and SNMP together: the problem is on NetMonitor's side (its
  // own link, IP change, or the switch it sits behind), not N separate outages.
  // Decided on full cycles only; a one-device refresh cannot tell the two apart.
  if (!deviceIds) await updateMonitoringPath(probes, startedAt);
  const quiet = monitoringLost !== null;
  const onSuppressed = (id: string) => monitoringLost?.devices.add(id);

  // Phase 2: store each result. Statuses stay truthful (Offline) even when quiet;
  // only the per-device alerts are held back.
  const outcomes = await mapLimit(probes, env.snmp.concurrency, async ({ device, result, icmp, pollTimestamp }) => {
    try {
      const applied = await applyResult(device, result, icmp, pollTimestamp, settings, { quiet, onSuppressed });
      return { device, ...applied };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to store poll result';
      console.error(`[poller] ${device.name}: ${message}`);
      return { device, ok: false, error: message, responseMs: result.responseMs };
    }
  });

  if (outcomes.some(o => o.ok)) {
    await refreshVlanRollups(settings);
  }
  // APs ride the same cycle, but only on a full cycle, not a single-device refresh
  if (!deviceIds) {
    await pollAccessPoints(timeoutMs, { quiet, onSuppressed: id => monitoringLost?.aps.add(id) }).catch(error =>
      console.error('[poller] access points:', error instanceof Error ? error.message : error)
    );
    await raiseHeldBackAlerts();
  }
  if (internetProbe) {
    await applyInternetResult(await internetProbe, quiet).catch(error =>
      console.error('[poller] internet check:', error instanceof Error ? error.message : error)
    );
  }
  await syncTopologyStatus();
  await pruneTelemetry();
  await pruneLogs();

  const finished = Date.now();
  const summary: PollCycleSummary = {
    startedAt,
    finishedAt: nowTimestamp(new Date(finished)),
    durationMs: finished - started,
    polled: pollable.length,
    reachable: outcomes.filter(o => o.ok).length,
    failed: outcomes.filter(o => !o.ok).length,
    skipped: all.length - pollable.length,
    devices: outcomes.map(o => ({
      id: o.device.id,
      name: o.device.name,
      ip: o.device.ip,
      ok: o.ok,
      error: o.error,
      responseMs: o.responseMs,
    })),
  };

  lastSummary = summary;
  events.publish({
    type: 'telemetry',
    at: summary.finishedAt,
    polled: summary.polled,
    reachable: summary.reachable,
    failed: summary.failed,
  });

  return summary;
};

/** Delete telemetry older than TELEMETRY_RETENTION_HOURS so the database stays small. */
const pruneTelemetry = async (): Promise<void> => {
  const cutoff = BigInt(Date.now() - env.telemetryRetentionHours * 3600 * 1000);
  await prisma.telemetrySample.deleteMany({ where: { takenAtMs: { lt: cutoff } } });
};

export const getLastCycleSummary = (): PollCycleSummary | null => lastSummary;

/**
 * A cycle summary as a given role may see it. Viewers keep the counts and the
 * per-device ok flag but not the error text or response times, which are device
 * detail (ทก. 2.3.6.2.3).
 */
export const summaryForRole = (
  summary: PollCycleSummary,
  role: string
): Omit<PollCycleSummary, 'devices'> & {
  devices: Array<Pick<PollCycleSummary['devices'][number], 'id' | 'name' | 'ip' | 'ok'> & Partial<PollCycleSummary['devices'][number]>>;
} => {
  if (role === 'Admin' || role === 'Engineer') return summary;
  return {
    ...summary,
    devices: summary.devices.map(({ id, name, ip, ok }) => ({ id, name, ip, ok })),
  };
};

/**
 * Start the scheduler.
 *
 * Re-reads `snmpInterval` after every cycle, so saving a new interval on the Settings
 * page takes effect without a restart. A cycle that overruns the interval simply
 * delays the next one instead of stacking.
 */
export const startPoller = (): void => {
  if (!env.pollerEnabled) {
    console.log('[poller] disabled by POLLER_ENABLED=false — the API will serve whatever is already in the database');
    return;
  }

  const scheduleNext = async (): Promise<void> => {
    const settings = await getSettings().catch(() => null);
    const seconds = Math.max(15, settings?.snmpInterval ?? 300);
    timer = setTimeout(() => void tick(), seconds * 1000);
  };

  const tick = async (): Promise<void> => {
    try {
      const summary = await runPollCycle();
      console.log(
        `[poller] ${summary.finishedAt} polled ${summary.polled} device(s) in ${summary.durationMs} ms ` +
          `(${summary.reachable} reachable, ${summary.failed} failed)`
      );
    } catch (error) {
      console.error('[poller] cycle failed:', error instanceof Error ? error.message : error);
    } finally {
      void scheduleNext();
    }
  };

  // First cycle shortly after boot so the UI is not empty on the first page load
  timer = setTimeout(() => void tick(), 2000);
  console.log('[poller] started');
};

export const stopPoller = (): void => {
  if (timer) clearTimeout(timer);
  timer = null;
};
