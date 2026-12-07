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
import { applyVlanRules } from './vlan-placement.js';
import { ping, type PingResult } from '../utils/ping.js';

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

  const vlanNameById = new Map(
    (await prisma.vlan.findMany({ select: { id: true, name: true } })).map(v => [v.id, v.name])
  );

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

    if (status !== 'down') portsUp += 1;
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

  // One transaction per device: SQLite allows one writer, and ~28 parallel upserts per device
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

/** Add VLANs the collector found on a device, without touching ones a human created. */
const persistDiscoveredVlans = async (vlans: Array<{ id: number; name: string }>): Promise<void> => {
  if (vlans.length === 0) return;
  const existing = new Set((await prisma.vlan.findMany({ select: { id: true } })).map(v => v.id));
  const fresh = vlans.filter(v => !existing.has(v.id));
  if (fresh.length === 0) return;

  await prisma.vlan.createMany({
    data: fresh.map(vlan => ({
      id: vlan.id,
      name: vlan.name,
      description: 'Discovered over SNMP',
      discovered: true,
      status: 'active',
    })),
  });
  // New VLANs go straight into their building / floor / room if a rule knows them
  await applyVlanRules();
};

/** Recompute the per-VLAN rollups the VLAN page shows, from the live port rows. */
const refreshVlanRollups = async (settings: Settings): Promise<void> => {
  // Ports of a device that did not answer SNMP this cycle keep their last-read status
  // (see applyResult), which is not live: leave them out of the active-port count.
  const ports = await prisma.port.findMany({
    where: {
      device: {
        status: { not: 'offline' },
        OR: [{ statusReason: null }, { statusReason: { notIn: ['icmp_timeout', 'snmp_silent'] } }],
      },
    },
    select: { vlan: true, status: true, inTrafficMbps: true, outTrafficMbps: true },
  });

  const stats = new Map<number, { active: number; traffic: number }>();
  for (const port of ports) {
    const entry = stats.get(port.vlan) ?? { active: 0, traffic: 0 };
    if (port.status === 'up' || port.status === 'warning') entry.active += 1;
    entry.traffic += port.inTrafficMbps + port.outTrafficMbps;
    stats.set(port.vlan, entry);
  }

  const vlans = await prisma.vlan.findMany({ select: { id: true, name: true, subnet: true } });

  // ทก. 2.3.11.1.4: VLAN traffic over the limit. 0 disables the check.
  const limit = settings.vlanTrafficThresholdMbps;
  for (const vlan of vlans) {
    const traffic = Math.round((stats.get(vlan.id)?.traffic ?? 0) * 100) / 100;
    const deviceName = `VLAN ${vlan.id} (${vlan.name})`;
    if (limit > 0 && traffic > limit) {
      await raiseAlert({
        deviceName,
        deviceIp: vlan.subnet,
        severity: traffic > limit * 1.5 ? 'critical' : 'warning',
        category: ALERT_CATEGORY.traffic,
        message: `VLAN ${vlan.id} carries ${traffic} Mbps, over the ${limit} Mbps threshold.`,
        messageTh: `ทราฟฟิกใน VLAN ${vlan.id} อยู่ที่ ${traffic} Mbps เกินเกณฑ์ ${limit} Mbps`,
      });
    } else {
      await autoResolveAlerts(deviceName, ALERT_CATEGORY.traffic, `Back under the VLAN threshold (${traffic} Mbps)`);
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

/** Interface names this device has at either end of a Topology link, lower-cased. */
const linkedPortNames = async (deviceId: string): Promise<Set<string>> => {
  const node = await prisma.topologyNode.findFirst({ where: { deviceId }, select: { id: true } });
  if (!node) return new Set();
  const links = await prisma.topologyLink.findMany({
    where: { OR: [{ source: node.id }, { target: node.id }] },
  });
  const names = new Set<string>();
  for (const link of links) {
    const name = link.source === node.id ? link.sourcePort : link.targetPort;
    if (name) names.add(name.toLowerCase());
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

const applyResult = async (
  device: Device,
  result: PollResult,
  icmp: PingResult,
  pollTimestamp: string,
  settings: Settings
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
    // comes back see every port as down -> up (a burst of fake %LINK-3-UPDOWN up entries)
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
      if (shouldAlert) {
        await raiseAlert({
          deviceName: device.name,
          deviceIp: device.ip,
          severity: 'critical',
          category: ALERT_CATEGORY.unreachable,
          message: `No answer to ICMP ping or SNMP. Ping: ${icmp.error ?? 'timeout'}. SNMP: ${result.error}`,
          messageTh: `อุปกรณ์ไม่ตอบทั้ง Ping และ SNMP (Ping: ${icmp.error ?? 'หมดเวลา'}, SNMP: ${result.error})`,
        });
        await writeLog({
          severity: 'Critical',
          host: device.name,
          ip: device.ip,
          tag: '%NETMON-2-DEVICE_UNREACHABLE',
          message: `Device stopped answering ping and SNMP: ${icmp.error ?? 'timeout'} / ${result.error}`,
        });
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
  await persistDiscoveredVlans(result.vlans);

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
        severity: result.temp >= settings.tempThreshold + 10 ? 'critical' : 'warning',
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
    const wasUp = before.status === 'up' || before.status === 'warning' || before.status === 'error';
    const watched =
      before.monitored ||
      Boolean(before.neighborName) ||
      neighborByIf.has(iface.ifIndex) ||
      linkedPorts.has(iface.name.toLowerCase());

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

    if (wasUp && after === 'down') {
      logs.push({
        facility: 'LINK',
        severity: 'Warning',
        host: device.name,
        ip: device.ip,
        tag: '%LINK-3-UPDOWN',
        message: `Interface ${iface.name}, changed state to down`,
      });
    }
    if (!wasUp && after === 'up') {
      logs.push({
        facility: 'LINK',
        severity: 'Notice',
        host: device.name,
        ip: device.ip,
        tag: '%LINK-3-UPDOWN',
        message: `Interface ${iface.name}, changed state to up`,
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

  const outcomes = await mapLimit(pollable, env.snmp.concurrency, async device => {
    const pollTimestamp = nowTimestamp();
    // One ICMP echo alongside the SNMP poll, inside the same cycle: no extra loop and
    // never more often than snmpInterval (ทก. 2.4.6, constant pinging floods the network)
    const [result, icmp] = await Promise.all([
      pollDevice(targetFromDevice(device, { timeoutMs })),
      ping(device.ip, timeoutMs),
    ]);
    try {
      const applied = await applyResult(device, result, icmp, pollTimestamp, settings);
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
    await pollAccessPoints(timeoutMs).catch(error =>
      console.error('[poller] access points:', error instanceof Error ? error.message : error)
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

/** Delete telemetry older than TELEMETRY_RETENTION_HOURS so SQLite stays small. */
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
