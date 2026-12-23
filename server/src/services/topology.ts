import { prisma } from '../prisma.js';
import { uid } from '../utils/id.js';
import { writeLogs, type LogInput } from './logs.js';

export const LINK_TYPES = ['fiber_10g', 'copper_1g', 'fiber_40g', 'trunk'] as const;
export type LinkType = (typeof LINK_TYPES)[number];

export const LINK_SPEED_LABEL: Record<string, string> = {
  fiber_10g: '10 Gbps SFP+',
  copper_1g: '1 Gbps Cat6',
  fiber_40g: '40 Gbps QSFP+',
  trunk: 'VLAN 802.1Q Trunk',
};

/** Pick the drawing style from the negotiated speed of the port the neighbour sits on. */
export const linkTypeForSpeed = (speedMbps: number): LinkType => {
  if (speedMbps >= 40000) return 'fiber_40g';
  if (speedMbps >= 10000) return 'fiber_10g';
  return 'copper_1g';
};

// ---------------------------------------------------------------- layered layout (ทก. 2.3.4.1)

/*
 * One band per layer, shown as 1-6: ISP / Internet (tier 0, below) -> Router -> Firewall -> Core
 * -> Distribution -> Access.
 * A band holds one or more lines of up to PER_LINE devices. Distribution and Access are
 * where most devices end up, so they start taller (2 and 3 lines); any band grows by
 * a line when it fills up, and the bands below it move down.
 *
 * KEEP IN SYNC with tierBands() in src/pages/TopologyPage.tsx, which draws the bands
 * from the same node counts.
 */
export const TIER_DEFAULT_LINES: Record<number, number> = { 1: 1, 2: 1, 3: 1, 4: 2, 5: 3 };
export const LINE_HEIGHT = 150;
export const PER_LINE = 6;
const BANDS_TOP = 10;
/** Gap between the top of a band (or line) and the top of its node card */
const NODE_OFFSET = 45;
const NODE_WIDTH = 176;
const NODE_GAP = 220;
/** Lines are centred on the default canvas width (1350px), which fits PER_LINE cards */
const CENTER_X = 675;
/**
 * Tier 0 = the Internet node (services/internet-check.ts), shown as layer "1. ISP / Internet" above Router.
 * It exists only while that node does, so the map without the Internet check is unchanged.
 */
export const INTERNET_TIER = 0;
export const INTERNET_BAND_HEIGHT = 120;
/** x that centres one node card on the canvas */
export const CENTERED_NODE_X = CENTER_X - NODE_WIDTH / 2;
/** y of the node card in the Internet band (always the first band) */
export const INTERNET_NODE_Y = BANDS_TOP + NODE_OFFSET;

export interface TierBand {
  tier: number;
  top: number;
  lines: number;
}

/** Where each layer's band starts and how many lines it has, from how many nodes it holds. */
export const tierBands = (countByTier: Record<number, number>): TierBand[] => {
  let top = BANDS_TOP;
  const bands: TierBand[] = [];
  if ((countByTier[INTERNET_TIER] ?? 0) > 0) {
    bands.push({ tier: INTERNET_TIER, top, lines: 1 });
    top += INTERNET_BAND_HEIGHT;
  }
  for (const tier of [1, 2, 3, 4, 5]) {
    const lines = Math.max(TIER_DEFAULT_LINES[tier], Math.ceil((countByTier[tier] ?? 0) / PER_LINE));
    bands.push({ tier, top, lines });
    top += lines * LINE_HEIGHT;
  }
  return bands;
};

/** y of the node cards on one line of a band */
export const lineY = (band: TierBand, line: number): number => band.top + NODE_OFFSET + line * LINE_HEIGHT;

/**
 * Run a change that may add or remove tier-0 nodes. The ISP / Internet band exists only
 * while tier 0 has a node, so when it appears every other node moves down by its height,
 * and up again when it goes, keeping each node inside its own layer band.
 */
export const withInternetBandShift = async (change: () => Promise<void>): Promise<void> => {
  const before = await prisma.topologyNode.count({ where: { tier: INTERNET_TIER } });
  await change();
  const after = await prisma.topologyNode.count({ where: { tier: INTERNET_TIER } });
  const dy = before === 0 && after > 0 ? INTERNET_BAND_HEIGHT : before > 0 && after === 0 ? -INTERNET_BAND_HEIGHT : 0;
  if (dy !== 0) {
    await prisma.topologyNode.updateMany({ where: { tier: { not: INTERNET_TIER } }, data: { y: { increment: dy } } });
  }
};

const countTiers = (nodes: Array<{ tier: number }>): Record<number, number> => {
  const counts: Record<number, number> = {};
  for (const n of nodes) counts[n.tier] = (counts[n.tier] ?? 0) + 1;
  return counts;
};

/** The first line of a layer, for a node that is about to be laid out properly. */
export const firstLineY = async (tier: number): Promise<number> => {
  const nodes = await prisma.topologyNode.findMany({ select: { tier: true } });
  const band = tierBands(countTiers(nodes)).find(b => b.tier === tier);
  return band ? lineY(band, 0) : 0;
};

/**
 * Put every node of the given tiers into its layer band, ordered so a child sits under
 * its parent (the x of the node it links to one layer up), then by name, wrapped into
 * lines of PER_LINE and each line centred. Tiers are done top-down, so a lower band
 * follows the one above it.
 */
export const layoutTiers = async (tiers: number[] = [INTERNET_TIER, 1, 2, 3, 4, 5]): Promise<void> => {
  const [nodes, links] = await Promise.all([prisma.topologyNode.findMany(), prisma.topologyLink.findMany()]);
  const bands = tierBands(countTiers(nodes));
  const position = new Map(nodes.map(n => [n.id, { x: n.x, tier: n.tier }]));

  for (const tier of [...new Set(tiers)].sort((a, b) => a - b)) {
    const row = nodes.filter(n => n.tier === tier);
    const band = bands.find(b => b.tier === tier);
    if (row.length === 0 || !band) continue;

    // The parent is the linked node in an upper tier; with several, the nearest layer wins
    const parentX = (id: string): number => {
      const ups = links
        .map(l => (l.source === id ? l.target : l.target === id ? l.source : null))
        .map(other => (other ? position.get(other) : undefined))
        .filter((p): p is { x: number; tier: number } => Boolean(p) && p!.tier < tier)
        .sort((a, b) => b.tier - a.tier);
      return ups.length > 0 ? ups[0].x : Number.MAX_SAFE_INTEGER;
    };

    const ordered = row
      .map(n => ({ node: n, px: parentX(n.id) }))
      .sort((a, b) => a.px - b.px || a.node.label.localeCompare(b.node.label));

    const updates = ordered.map(({ node }, i) => {
      const line = Math.floor(i / PER_LINE);
      const onLine = Math.min(PER_LINE, ordered.length - line * PER_LINE);
      const startX = Math.max(20, CENTER_X - ((onLine - 1) * NODE_GAP) / 2 - NODE_WIDTH / 2);
      const x = Math.round(startX + (i % PER_LINE) * NODE_GAP);
      position.set(node.id, { x, tier });
      return prisma.topologyNode.update({ where: { id: node.id }, data: { x, y: lineY(band, line) } });
    });
    await prisma.$transaction(updates);
  }
};

export interface ResolvedNeighbor {
  localPort: string;
  remotePort: string;
  remoteDeviceId: string;
  speedMbps: number;
  /** The local Port-channel this port is a member of ("Po1"), null for a plain cable */
  bundle?: string | null;
  /** Physical cables in the Port-channel (EtherChannel); set by groupParallelNeighbors */
  members?: number;
}

/** "Gi3/41" before "Gi3/43" before "Gi3/5" sorts by the numbers, as a person would. */
const byPortName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** "Gi1/0/1, Gi1/0/48" -> ["Gi1/0/1", "Gi1/0/48"] */
const portList = (ports?: string | null): string[] =>
  (ports ?? '')
    .split(',')
    .map(p => p.trim())
    .filter(Boolean);

/**
 * LLDP/CDP run per physical port, so an EtherChannel of four cables shows up as four
 * neighbour rows for the same device. Fold only the ports that the device itself reports as
 * members of one Port-channel into a single link: both ends list every member port
 * ("Gi3/41,Gi3/43,..."), in a stable order so the link isn't rewritten every poll.
 *
 * Two cables to the same device that are NOT in the same Port-channel (a routed uplink and a
 * VLAN access cable, say) stay two links: counting them as one bundle drew a 2 x 1 Gbps
 * EtherChannel on the Router - Core pair when they are separate cables.
 */
export const groupParallelNeighbors = (neighbors: ResolvedNeighbor[]): ResolvedNeighbor[] => {
  const groups = new Map<string, ResolvedNeighbor[]>();
  for (const neighbor of neighbors) {
    const key = `${neighbor.remoteDeviceId}|${neighbor.bundle ?? `cable:${neighbor.localPort}`}`;
    const group = groups.get(key) ?? [];
    group.push(neighbor);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => {
    if (group.length === 1) return { ...group[0], members: 1 };
    const sorted = [...group].sort((a, b) => byPortName(a.localPort, b.localPort));
    return {
      remoteDeviceId: group[0].remoteDeviceId,
      bundle: group[0].bundle ?? null,
      localPort: sorted.map(n => n.localPort).filter(Boolean).join(','),
      remotePort: sorted
        .map(n => n.remotePort)
        .filter(Boolean)
        .sort(byPortName)
        .join(','),
      // Link speed is per member; the drawing shows "N ×" in front of it
      speedMbps: Math.max(...group.map(n => n.speedMbps)),
      members: group.length,
    };
  });
};

/**
 * Port names compared across spellings: a switch names its own interface "Gi1/0/2" (ifName) while a
 * neighbour learns "GigabitEthernet1/0/2" over CDP/LLDP. Same port, so they must match.
 */
const PORT_PREFIX: Array<[RegExp, string]> = [
  [/^(?:tengigabitethernet|tengige|tengig|te)(?=\d)/, 'te'],
  [/^(?:twentyfivegige|twentyfivegigabitethernet|twe)(?=\d)/, 'twe'],
  [/^(?:fortygigabitethernet|fortygige|fo)(?=\d)/, 'fo'],
  [/^(?:hundredgige|hundredgigabitethernet|hu)(?=\d)/, 'hu'],
  [/^(?:gigabitethernet|gigethernet|gig|gi)(?=\d)/, 'gi'],
  [/^(?:fastethernet|fa)(?=\d)/, 'fa'],
  [/^(?:port-channel|portchannel|po)(?=\d)/, 'po'],
  [/^(?:ethernet|eth|et)(?=\d)/, 'et'],
];
export const portKey = (name: string): string => {
  const lower = name.trim().toLowerCase().replace(/\s+/g, '');
  for (const [pattern, short] of PORT_PREFIX) {
    if (pattern.test(lower)) return lower.replace(pattern, short);
  }
  return lower;
};
const samePort = (a: string, b: string): boolean => portKey(a) === portKey(b);

/** A far end that still lists more ports than the neighbour reports is narrowed to what it reports. */
const narrowPorts = (current: string | null, reported: string): string => {
  const cur = portList(current);
  const rep = portList(reported);
  if (cur.length > rep.length && rep.length > 0 && rep.every(p => cur.some(c => samePort(c, p)))) return rep.join(',');
  return current ?? '';
};

// Polls run side by side; two of them reporting the same new cable would each create it
let linkSyncChain: Promise<void> = Promise.resolve();

/**
 * Port-channels each device reported at its last poll, kept for the other end of the cable:
 * device -> neighbour device -> [ports of that device in one bundle]. A cable bundle is one thing, but
 * only one side may be able to say so (the other switch may not expose its Port-channel over SNMP),
 * and when each end drew it its own way the two polls kept rewriting each other's link. In memory only;
 * after a restart it is learned again from the next poll.
 */
const peerBundles = new Map<string, Map<string, string[][]>>();

/**
 * Turn LLDP/CDP neighbours into Topology links with port names on both ends (ทก. 2.3.4.3).
 *
 * - Both devices must already be on the map; the poller never adds nodes by itself.
 * - A link is one cable, or one Port-channel. Several links may join the same two nodes.
 * - An existing link keeps whatever port names a human typed; only blanks are filled,
 *   and links the poller created itself are kept current.
 * - The upper tier (lower number) becomes the source, so the line reads Core -> Distribution.
 * - Ports the device reports as members of one Port-channel become one EtherChannel link (`members`).
 */
export const syncDiscoveredLinks = (deviceId: string, polled: ResolvedNeighbor[]): Promise<void> => {
  const run = linkSyncChain.then(() => syncLinksNow(deviceId, polled));
  linkSyncChain = run.catch(() => undefined);
  return run;
};

const syncLinksNow = async (deviceId: string, polled: ResolvedNeighbor[]): Promise<void> => {
  if (polled.length === 0) return;

  // A cable that the far switch reports as part of a Port-channel is bundled even if this end cannot tell
  const withPeerBundles = polled.map(n => {
    if (n.bundle) return n;
    const groups = peerBundles.get(n.remoteDeviceId)?.get(deviceId) ?? [];
    const index = groups.findIndex(ports => ports.some(p => samePort(p, n.remotePort)));
    return index >= 0 ? { ...n, bundle: `peer:${n.remoteDeviceId}:${index}` } : n;
  });
  const neighbors = groupParallelNeighbors(withPeerBundles);

  const asserted = new Map<string, string[][]>();
  for (const n of neighbors) {
    if ((n.members ?? 1) < 2) continue;
    asserted.set(n.remoteDeviceId, [...(asserted.get(n.remoteDeviceId) ?? []), portList(n.localPort)]);
  }
  peerBundles.set(deviceId, asserted);

  const ownNode = await prisma.topologyNode.findFirst({ where: { deviceId } });
  if (!ownNode) return;

  const remoteNodes = await prisma.topologyNode.findMany({
    where: { deviceId: { in: neighbors.map(n => n.remoteDeviceId) } },
  });
  const nodeByDevice = new Map(remoteNodes.map(n => [n.deviceId as string, n]));
  const logs: LogInput[] = [];
  const claimed = new Set<string>();

  for (const neighbor of neighbors) {
    const remote = nodeByDevice.get(neighbor.remoteDeviceId);
    if (!remote || remote.id === ownNode.id) continue;

    const candidates = await prisma.topologyLink.findMany({
      where: {
        OR: [
          { source: ownNode.id, target: remote.id },
          { source: remote.id, target: ownNode.id },
        ],
      },
    });
    const ownEndOf = (link: (typeof candidates)[number]) =>
      portList(link.source === ownNode.id ? link.sourcePort : link.targetPort);
    const reportedHere = new Set(
      neighbors.filter(n => n.remoteDeviceId === neighbor.remoteDeviceId).flatMap(n => portList(n.localPort))
    );
    const mine = portList(neighbor.localPort);
    const free = candidates.filter(l => !claimed.has(l.id));

    // 1) the link that already has one of these ports at our end
    // 2) a link the poller made whose port at our end is no longer reported (cable moved, or an
    //    old link that wrongly folded several cables together)
    // 3) a link a human drew without port names
    const existing =
      free.find(l => ownEndOf(l).some(p => mine.some(m => samePort(m, p)))) ??
      free.find(l => l.discovered && !ownEndOf(l).some(p => [...reportedHere].some(r => samePort(r, p))) && ownEndOf(l).length > 0) ??
      free.find(l => ownEndOf(l).length === 0 && !l.sourcePort && !l.targetPort);

    if (existing) {
      claimed.add(existing.id);

      // A bundle replaces the separate links the same cables were drawn as before (this end or the
      // far end reported them one by one earlier). Only links discovery made, whose ports are all in the bundle.
      if (mine.length > 1) {
        for (const other of free) {
          if (other.id === existing.id || claimed.has(other.id) || !other.discovered) continue;
          const own = ownEndOf(other);
          if (own.length === 0 || !own.every(p => mine.some(m => samePort(m, p)))) continue;
          await prisma.topologyLink.delete({ where: { id: other.id } });
          claimed.add(other.id);
        }
      }

      const ownIsSource = existing.source === ownNode.id;
      const ownEnd = ownIsSource ? existing.sourcePort : existing.targetPort;
      const farEnd = ownIsSource ? existing.targetPort : existing.sourcePort;

      // A link whose ports nobody typed belongs to discovery. There, each switch is the
      // authority on its own interface name; what it says about the far end only fills a
      // blank until the far switch reports for itself. Ports a human typed are never touched.
      const ownedByDiscovery = existing.discovered || (!existing.sourcePort && !existing.targetPort);
      const nextOwn = ownedByDiscovery ? neighbor.localPort || ownEnd : ownEnd || neighbor.localPort;
      const nextFar = ownedByDiscovery
        ? narrowPorts(farEnd, neighbor.remotePort) || neighbor.remotePort
        : farEnd || neighbor.remotePort;
      const sourcePort = (ownIsSource ? nextOwn : nextFar) || null;
      const targetPort = (ownIsSource ? nextFar : nextOwn) || null;

      // Cable count: discovery keeps its own links current, and fills in a bundle on a link a
      // human drew as a single cable; a count a human set to more than one is left alone
      const members = neighbor.members ?? 1;
      const currentMembers = existing.members ?? 1;
      const nextMembers = ownedByDiscovery || (currentMembers === 1 && members > 1) ? members : currentMembers;
      if (nextMembers !== currentMembers) {
        await prisma.topologyLink.update({ where: { id: existing.id }, data: { members: nextMembers } });
      }

      if (sourcePort !== existing.sourcePort || targetPort !== existing.targetPort) {
        await prisma.topologyLink.update({
          where: { id: existing.id },
          data: { sourcePort, targetPort, ...(ownedByDiscovery ? { discovered: true } : {}) },
        });
        if (!existing.sourcePort && !existing.targetPort) {
          logs.push({
            severity: 'Notice',
            host: ownNode.label,
            ip: ownNode.ip,
            tag: '%NETMON-5-LINK_DISCOVERED',
            message: `Link ports learned over LLDP/CDP: ${ownNode.label} ${neighbor.localPort} <-> ${remote.label} ${neighbor.remotePort}`,
          });
        }
      }
      continue;
    }

    const ownIsSource = ownNode.tier <= remote.tier;
    const linkType = linkTypeForSpeed(neighbor.speedMbps);
    const created = await prisma.topologyLink.create({
      data: {
        id: uid('link'),
        source: ownIsSource ? ownNode.id : remote.id,
        target: ownIsSource ? remote.id : ownNode.id,
        sourcePort: ownIsSource ? neighbor.localPort : neighbor.remotePort,
        targetPort: ownIsSource ? neighbor.remotePort : neighbor.localPort,
        linkType,
        speed: LINK_SPEED_LABEL[linkType],
        status: 'up',
        discovered: true,
        members: neighbor.members ?? 1,
      },
    });
    claimed.add(created.id);
    logs.push({
      severity: 'Notice',
      host: ownNode.label,
      ip: ownNode.ip,
      tag: '%NETMON-5-LINK_DISCOVERED',
      message:
        `Topology link discovered over LLDP/CDP: ${ownNode.label} ${neighbor.localPort} <-> ${remote.label} ${neighbor.remotePort}` +
        ((neighbor.members ?? 1) > 1 ? ` (EtherChannel, ${neighbor.members} cables)` : ''),
    });
  }

  await writeLogs(logs);
};
