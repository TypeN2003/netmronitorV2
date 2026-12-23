import type { Device } from '@prisma/client';
import { prisma } from '../prisma.js';
import { env } from '../env.js';
import { pollDevice } from '../snmp/collector.js';
import { targetFromDevice } from '../snmp/target.js';
import { writeLog } from './logs.js';

/**
 * Network discovery: find switches and routers that are not registered yet by following
 * LLDP/CDP neighbours outwards from the devices we already monitor (ทก. 2.3.4.1, 2.3.4.3).
 *
 * Read-only: SNMP GET/WALK only, the same reads a normal poll does. Nothing is registered
 * here; the result is a list a person picks from, and each pick goes through the normal
 * POST /api/devices (with copySnmpFromDeviceId, so the credentials never reach the browser).
 */

export type DiscoveredStatus = 'reachable' | 'unreachable' | 'no_ip';

export interface DiscoveredLink {
  /** The device the neighbour was seen from */
  fromName: string;
  fromIp: string;
  localPort: string;
  remotePort: string;
}

export interface DiscoveredDevice {
  /** Management IPv4 the neighbour advertised; '' when it advertised none */
  ip: string;
  name: string;
  status: DiscoveredStatus;
  /** Hops from the nearest registered device (1 = a direct neighbour) */
  depth: number;
  vendor: string;
  model: string;
  sysDescr: string;
  /** Device type to register it as, guessed from sysDescr / model; the person can change it */
  suggestedType: string;
  /** Registered device whose SNMP credentials reached it (and are copied when it is added) */
  credentialsFromDeviceId: string;
  credentialsFromName: string;
  /** Every cable it was seen on (several cables to one device are not necessarily one EtherChannel) */
  links: DiscoveredLink[];
  error?: string;
}

export interface DiscoveryResult {
  scanned: number;
  durationMs: number;
  devices: DiscoveredDevice[];
}

/** Guess the inventory type from what the device says about itself. */
export const suggestDeviceType = (sysDescr: string, model: string): string => {
  const text = `${sysDescr} ${model}`;
  if (/\bASA\b|Adaptive Security|FortiGate|FortiOS|PAN-OS|\bSRX\d|firewall/i.test(text)) return 'Firewall';
  if (/cat4500|Catalyst 4[05]\d\d|C45\d\d|WS-C45|cat6k|C65\d\d|C9[56]\d\d|Nexus|N[3579]K/i.test(text)) return 'Core Switch';
  if (/C2960|WS-C29|C1000|C9200|\bSG\d{3}|\bCBS\d|Smart ?Switch|Edge/i.test(text)) return 'Edge Switch';
  if (/\bISR\d*|\bASR\d|C8[23]\d\d|C11\d\d|Router(?!.*Switch)|RouterOS/i.test(text)) return 'Router';
  return 'Distribution Switch';
};

const shortName = (name: string) => name.trim().split('.')[0] ?? name.trim();

let running = false;

export class DiscoveryBusyError extends Error {}

interface QueueItem {
  ip: string;
  depth: number;
  /** Registered device to borrow SNMP credentials from */
  credentials: Device;
  /** Set when this is a newly found device rather than a registered one */
  found?: DiscoveredDevice;
}

/**
 * Walk outwards from `seedDeviceIds` (default: every polled device with SNMP) for up to
 * `maxDepth` hops, or until `maxDevices` new devices have been found.
 */
export const discoverNetwork = async (options: {
  seedDeviceIds?: string[];
  maxDepth?: number;
  maxDevices?: number;
  author?: string;
}): Promise<DiscoveryResult> => {
  if (running) throw new DiscoveryBusyError('A discovery is already running');
  running = true;
  const started = Date.now();
  try {
    const maxDepth = Math.min(5, Math.max(1, options.maxDepth ?? 3));
    const maxDevices = Math.min(200, Math.max(1, options.maxDevices ?? 100));

    const registered = await prisma.device.findMany();
    const byIp = new Map(registered.map(d => [d.ip, d]));
    const byName = new Map(registered.map(d => [d.name.toLowerCase(), d]));
    const seeds = registered.filter(d =>
      options.seedDeviceIds?.length ? options.seedDeviceIds.includes(d.id) : d.pollEnabled
    );

    const found = new Map<string, DiscoveredDevice>(); // key: ip, or "name:<name>" without one
    const visited = new Set<string>();
    let level: QueueItem[] = seeds.map(d => ({ ip: d.ip, depth: 0, credentials: d }));
    let scanned = 0;

    while (level.length > 0) {
      const next: QueueItem[] = [];
      // Same concurrency limit as the poller, so discovery can't flood the network
      for (let i = 0; i < level.length; i += env.snmp.concurrency) {
        const chunk = level.slice(i, i + env.snmp.concurrency);
        await Promise.all(
          chunk.map(async item => {
            if (visited.has(item.ip)) return;
            visited.add(item.ip);
            scanned++;
            const target = targetFromDevice(item.credentials, { ip: item.ip });
            const result = await pollDevice(target);

            if (!result.reachable) {
              if (item.found) {
                item.found.status = 'unreachable';
                item.found.error = result.error;
              }
              return;
            }
            const self = registered.find(d => d.ip === item.ip);
            const selfName = self?.name ?? (shortName(result.sysName) || item.ip);
            if (item.found) {
              item.found.status = 'reachable';
              item.found.name = shortName(result.sysName) || item.found.name;
              item.found.vendor = result.vendorLabel;
              item.found.model = result.model;
              item.found.sysDescr = result.sysDescr;
              item.found.suggestedType = suggestDeviceType(result.sysDescr, result.model);
            }

            for (const n of result.neighbors) {
              const known = (n.remoteIp && byIp.get(n.remoteIp)) || byName.get(n.remoteName.toLowerCase());
              const link: DiscoveredLink = {
                fromName: selfName,
                fromIp: item.ip,
                localPort: n.localPort,
                remotePort: n.remotePort,
              };
              if (known) {
                // Registered already: walk through it with its own credentials
                if (item.depth + 1 <= maxDepth && !visited.has(known.ip)) {
                  next.push({ ip: known.ip, depth: item.depth + 1, credentials: known });
                }
                continue;
              }
              const key = n.remoteIp ?? `name:${n.remoteName.toLowerCase()}`;
              let entry = found.get(key);
              if (!entry) {
                // Past the depth the person chose: it would never be tried, so listing it as
                // "not answering SNMP" would be wrong. Raising the depth finds it.
                if (item.depth + 1 > maxDepth) continue;
                if (found.size >= maxDevices) continue;
                entry = {
                  ip: n.remoteIp ?? '',
                  name: n.remoteName || n.remoteIp || '?',
                  status: n.remoteIp ? 'unreachable' : 'no_ip',
                  depth: item.depth + 1,
                  vendor: '',
                  model: '',
                  sysDescr: '',
                  suggestedType: 'Distribution Switch',
                  credentialsFromDeviceId: item.credentials.id,
                  credentialsFromName: item.credentials.name,
                  links: [],
                };
                found.set(key, entry);
                if (n.remoteIp) {
                  next.push({ ip: n.remoteIp, depth: item.depth + 1, credentials: item.credentials, found: entry });
                }
              }
              if (!entry.links.some(l => l.fromIp === link.fromIp && l.localPort === link.localPort)) {
                entry.links.push(link);
              }
            }
          })
        );
      }
      level = next;
    }

    const devices = [...found.values()].sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
    await writeLog({
      severity: 'Info',
      host: 'NetMonitor',
      ip: '',
      tag: '%NETMON-6-DISCOVERY',
      message:
        `Network discovery${options.author ? ` by ${options.author}` : ''}: scanned ${scanned} device(s), ` +
        `found ${devices.length} not registered (${devices.filter(d => d.status === 'reachable').length} answering SNMP)`,
    });
    return { scanned, durationMs: Date.now() - started, devices };
  } finally {
    running = false;
  }
};
