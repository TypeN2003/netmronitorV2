import type { Vlan } from '@prisma/client';
import { prisma } from '../prisma.js';
import type { PolledSvi, PolledVlan } from '../snmp/collector.js';
import { uid } from '../utils/id.js';
import { applyVlanRules } from './vlan-placement.js';

/**
 * One VLAN row = one VLAN id on one gateway switch (CLAUDE.md "VLAN แยกตามสวิตช์เกตเวย์").
 *
 * VLAN numbers are local to a building: VLAN 305 on R101C (10.55.10.0/24) and VLAN 305
 * on R330A (10.55.31.0/24) are different networks. The switch that owns a VLAN is the
 * one with an addressed SVI ("interface Vlan305"), i.e. its gateway. Access switches
 * that only carry the VLAN at layer 2 do not get rows of their own; their ports count
 * toward the gateway they hang off (nearest by Topology links).
 *
 * A row with deviceId = null is a VLAN seen only on L2 switches (or documented by hand
 * without a switch, or left from before this change). The first gateway that shows up
 * for that VLAN id takes the row over, so its building/room placement is kept.
 */

/**
 * Rows from before VLANs were split per switch used the VLAN number as `_id`. Give
 * them a string id and move the number to `vlanId`, before Prisma reads the collection
 * (a numeric `_id` does not fit `id String`). Runs on the server, no data round-trip.
 */
export const migrateLegacyVlans = async (): Promise<number> => {
  const legacy = { _id: { $type: 'number' } };
  const count = (await prisma.$runCommandRaw({ count: 'Vlan', query: legacy })) as { n?: number };
  if (!count.n) return 0;

  await prisma.$runCommandRaw({
    aggregate: 'Vlan',
    pipeline: [
      { $match: legacy },
      {
        $addFields: {
          vlanId: '$_id',
          deviceId: null,
          _id: { $concat: ['vlan-legacy-', { $toString: '$_id' }] },
        },
      },
      { $merge: { into: 'Vlan', on: '_id', whenMatched: 'keepExisting', whenNotMatched: 'insert' } },
    ],
    cursor: {},
  });
  await prisma.$runCommandRaw({ delete: 'Vlan', deletes: [{ q: legacy, limit: 0 }] });
  return count.n;
};

// ---------------------------------------------------------------- discovery

/** Devices are polled in parallel; discovery is serialized so two polls never create the same row twice. */
let discoveryChain: Promise<unknown> = Promise.resolve();

/**
 * Record what one device told us: its SVIs make it the gateway of those VLANs; VLANs
 * it only carries are recorded once (deviceId null) if no row has that number yet.
 * Rows a person created are only filled in where empty, never overwritten.
 */
export const persistDiscoveredVlans = (
  device: { id: string },
  vlans: PolledVlan[],
  svis: PolledSvi[]
): Promise<void> => {
  const run = discoveryChain.then(() => discover(device, vlans, svis));
  discoveryChain = run.catch(() => undefined);
  return run;
};

const discover = async (device: { id: string }, vlans: PolledVlan[], svis: PolledSvi[]): Promise<void> => {
  if (vlans.length === 0 && svis.length === 0) return;
  const rows = await prisma.vlan.findMany({
    select: { id: true, vlanId: true, deviceId: true, subnet: true, gateway: true },
  });
  const nameOf = new Map(vlans.map(v => [v.id, v.name]));
  let changed = false;

  for (const svi of svis) {
    const own = rows.find(r => r.vlanId === svi.vlanId && r.deviceId === device.id);
    const unclaimed = rows.find(r => r.vlanId === svi.vlanId && r.deviceId === null);
    const target = own ?? unclaimed;
    if (target) {
      const data = {
        ...(target.deviceId === null ? { deviceId: device.id } : {}),
        ...(!target.subnet && svi.subnet ? { subnet: svi.subnet } : {}),
        ...(!target.gateway ? { gateway: svi.ip } : {}),
      };
      if (Object.keys(data).length > 0) {
        await prisma.vlan.update({ where: { id: target.id }, data });
        Object.assign(target, data);
        changed = true;
      }
      continue;
    }
    const id = uid('vlan');
    await prisma.vlan.create({
      data: {
        id,
        vlanId: svi.vlanId,
        deviceId: device.id,
        name: nameOf.get(svi.vlanId) ?? `VLAN${svi.vlanId}`,
        subnet: svi.subnet,
        gateway: svi.ip,
        description: 'Discovered over SNMP',
        discovered: true,
        status: 'active',
      },
    });
    rows.push({ id, vlanId: svi.vlanId, deviceId: device.id, subnet: svi.subnet, gateway: svi.ip });
    changed = true;
  }

  // Carried at layer 2 only: one shared row until a gateway for it is found
  const known = new Set(rows.map(r => r.vlanId));
  const fresh = vlans.filter(v => !known.has(v.id));
  if (fresh.length > 0) {
    await prisma.vlan.createMany({
      data: fresh.map(v => ({
        id: uid('vlan'),
        vlanId: v.id,
        deviceId: null,
        name: v.name,
        description: 'Discovered over SNMP',
        discovered: true,
        status: 'active',
      })),
    });
    changed = true;
  }

  // New or newly-owned VLANs go into their building / floor / room if a rule knows them
  if (changed) await applyVlanRules();
};

// ---------------------------------------------------------------- which row a port counts toward

type RowRef = Pick<Vlan, 'id' | 'vlanId' | 'deviceId'>;

/** Device ids next to each device on the Topology map. */
const deviceAdjacency = async (): Promise<Map<string, Set<string>>> => {
  const [nodes, links] = await Promise.all([
    prisma.topologyNode.findMany({ where: { deviceId: { not: null } }, select: { id: true, deviceId: true } }),
    prisma.topologyLink.findMany({ select: { source: true, target: true } }),
  ]);
  const deviceOf = new Map(nodes.map(n => [n.id, n.deviceId as string]));
  const adjacency = new Map<string, Set<string>>();
  const connect = (a: string, b: string) => {
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    adjacency.get(a)!.add(b);
  };
  for (const link of links) {
    const a = deviceOf.get(link.source);
    const b = deviceOf.get(link.target);
    if (a && b && a !== b) {
      connect(a, b);
      connect(b, a);
    }
  }
  return adjacency;
};

/**
 * Returns `(deviceId, vlanId) -> row id`: the row a port on that device in that VLAN
 * counts toward. Own SVI first; then the only row with that number; then the nearest
 * gateway over Topology links; then the shared (no gateway) row. null = no row.
 */
export const vlanRowResolver = async (rows: RowRef[]): Promise<(deviceId: string, vlanId: number) => string | null> => {
  const byVlan = new Map<number, RowRef[]>();
  for (const row of rows) {
    const list = byVlan.get(row.vlanId) ?? [];
    list.push(row);
    byVlan.set(row.vlanId, list);
  }
  const adjacency = await deviceAdjacency();
  const cache = new Map<string, string | null>();

  return (deviceId, vlanId) => {
    const key = `${deviceId}|${vlanId}`;
    if (cache.has(key)) return cache.get(key)!;
    const candidates = byVlan.get(vlanId) ?? [];
    let found: string | null = null;
    if (candidates.length === 1) found = candidates[0].id;
    else if (candidates.length > 1) {
      found = candidates.find(r => r.deviceId === deviceId)?.id ?? null;
      if (!found) {
        const gatewayRow = new Map(candidates.filter(r => r.deviceId).map(r => [r.deviceId as string, r.id]));
        // Breadth-first: the closest gateway wins, ties go to whichever link was found first
        const seen = new Set([deviceId]);
        let frontier = [deviceId];
        while (!found && frontier.length > 0) {
          const next: string[] = [];
          for (const current of frontier) {
            for (const neighbour of adjacency.get(current) ?? []) {
              if (seen.has(neighbour)) continue;
              seen.add(neighbour);
              const hit = gatewayRow.get(neighbour);
              if (hit) {
                found = hit;
                break;
              }
              next.push(neighbour);
            }
            if (found) break;
          }
          frontier = next;
        }
      }
      found ??= candidates.find(r => r.deviceId === null)?.id ?? null;
    }
    cache.set(key, found);
    return found;
  };
};
