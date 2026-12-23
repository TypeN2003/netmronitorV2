import React, { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLanguage } from '../context/LanguageContext';
import { useConfirmDelete } from '../components/common/ConfirmDeleteDialog';
import { useNetworkData } from '../context/NetworkDataContext';
import { useAuth } from '../context/AuthContext';
import { DiscoveryModal } from '../components/topology/DiscoveryModal';
import {
  GitFork,
  Cloud,
  Router,
  Shield,
  Server,
  Layers,
  Wifi,
  Users,
  Plus,
  Save,
  Trash2,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Search,
  Move,
  Link as LinkIcon,
  Radar,
  ChevronDown,
  ChevronUp,
  X,
  CheckCircle2,
  AlertTriangle,
  Info,
  Network,
} from 'lucide-react';
import { TopologyNode, TopologyLink, TopologyPoint } from '../types';

/** Bend points snap to this grid so right-angle cables line up neatly. */
const BEND_GRID = 10;
const snap = (v: number) => Math.max(0, Math.round(v / BEND_GRID) * BEND_GRID);

/**
 * Corners of a cable on the canvas: from a through its bend points to b. With route 'hv' / 'vh'
 * each leg turns one right angle, going horizontal / vertical first (ทก. 2.3.4.1).
 */
const cablePath = (
  a: TopologyPoint,
  b: TopologyPoint,
  route: TopologyLink['route'],
  points: TopologyPoint[] = []
): TopologyPoint[] => {
  const stops = [a, ...points, b];
  if (!route || route === 'straight') return stops;
  const out: TopologyPoint[] = [a];
  for (let i = 1; i < stops.length; i++) {
    const p = stops[i - 1];
    const q = stops[i];
    const corner = route === 'hv' ? { x: q.x, y: p.y } : { x: p.x, y: q.y };
    const same = (u: TopologyPoint, v: TopologyPoint) => u.x === v.x && u.y === v.y;
    if (!same(corner, p) && !same(corner, q)) out.push(corner);
    out.push(q);
  }
  return out;
};

/** Distance from point c to the segment p-q. */
const distanceToSegment = (c: TopologyPoint, p: TopologyPoint, q: TopologyPoint) => {
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((c.x - p.x) * dx + (c.y - p.y) * dy) / len2));
  return Math.hypot(c.x - (p.x + t * dx), c.y - (p.y + t * dy));
};

/** Half the node box (176 x 54, w-44 / h-[54px] on the node div): cables start at its edge, not under it. */
const NODE_HALF_W = 88;
const NODE_HALF_H = 27;

/** Where the line from a node's centre toward another point crosses the node's box. */
const edgePoint = (center: TopologyPoint, toward: TopologyPoint): TopologyPoint => {
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  if (!dx && !dy) return center;
  const t = Math.min(dx ? NODE_HALF_W / Math.abs(dx) : Infinity, dy ? NODE_HALF_H / Math.abs(dy) : Infinity);
  return { x: center.x + dx * t, y: center.y + dy * t };
};

/** Gap between the parallel lines of an EtherChannel */
const MEMBER_SPACING = 4;

/** Gap between separate cables that join the same two devices (not one bundle) */
const PAIR_SPACING = 26;

/** The same path shifted sideways by d pixels (mitred at the bends), for parallel EtherChannel lines. */
const offsetPath = (path: TopologyPoint[], d: number): TopologyPoint[] => {
  if (d === 0) return path;
  const normal = (p: TopologyPoint, q: TopologyPoint) => {
    const length = Math.hypot(q.x - p.x, q.y - p.y) || 1;
    return { x: -(q.y - p.y) / length, y: (q.x - p.x) / length };
  };
  return path.map((point, i) => {
    const before = i > 0 ? normal(path[i - 1], point) : null;
    const after = i < path.length - 1 ? normal(point, path[i + 1]) : null;
    const n0 = before ?? after!;
    const n1 = after ?? before!;
    const sum = { x: n0.x + n1.x, y: n0.y + n1.y };
    const length = Math.hypot(sum.x, sum.y);
    if (length < 1e-6) return { x: point.x + n0.x * d, y: point.y + n0.y * d };
    const n = { x: sum.x / length, y: sum.y / length };
    const scale = d / Math.max(0.3, n.x * n0.x + n.y * n0.y);
    return { x: point.x + n.x * scale, y: point.y + n.y * scale };
  });
};

/** Angle in degrees of the longest leg, for the EtherChannel ring drawn across it. */
const longestLegAngle = (path: TopologyPoint[]): number => {
  let best = 0;
  let bestLength = -1;
  for (let i = 1; i < path.length; i++) {
    const dx = path[i].x - path[i - 1].x;
    const dy = path[i].y - path[i - 1].y;
    const length = Math.hypot(dx, dy);
    if (length > bestLength) {
      bestLength = length;
      best = (Math.atan2(dy, dx) * 180) / Math.PI;
    }
  }
  return best;
};

/** Middle of the longest leg: where the speed badge and the cable popover go. */
const longestLegMiddle = (path: TopologyPoint[]): TopologyPoint => {
  let best = { x: (path[0].x + path[path.length - 1].x) / 2, y: (path[0].y + path[path.length - 1].y) / 2 };
  let bestLength = -1;
  for (let i = 1; i < path.length; i++) {
    const length = Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
    if (length > bestLength) {
      bestLength = length;
      best = { x: (path[i].x + path[i - 1].x) / 2, y: (path[i].y + path[i - 1].y) / 2 };
    }
  }
  return best;
};

/** "TenGigabitEthernet1/0/1" -> "Te1/0/1", the way Cisco prints it in show commands. */
/**
 * EtherChannel member ports as one label: "Gi3/41,Gi3/43,Gi3/45,Gi3/47" -> "Gi3/41,43,45,47",
 * and a run of neighbours "Te1/1/1,Te1/1/2,Te1/1/3,Te1/1/4" -> "Te1/1/1-4".
 */
const shortMemberList = (ports: string[]): string => {
  const parts = ports.map(p => p.match(/^(.*?)(\d+)$/));
  const prefix = parts[0]?.[1];
  if (!prefix || parts.some(m => !m || m[1] !== prefix)) return ports.join(',');
  const numbers = parts.map(m => Number(m![2])).sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < numbers.length; i++) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
    runs.push(j > i ? `${numbers[i]}-${numbers[j]}` : String(numbers[i]));
    i = j;
  }
  return prefix + runs.join(',');
};

const shortIfName = (name: string): string =>
  name.includes(',')
    ? shortMemberList(name.split(',').map(part => shortIfName(part.trim())))
    : name
    .replace(/^HundredGig(abit)?E(thernet)?/i, 'Hu')
    .replace(/^FortyGig(abit)?E(thernet)?/i, 'Fo')
    .replace(/^TwentyFiveGig(abit)?E(thernet)?/i, 'Twe')
    .replace(/^TenGig(abit)?E(thernet)?/i, 'Te')
    .replace(/^GigabitEthernet/i, 'Gi')
    .replace(/^FastEthernet/i, 'Fa')
    .replace(/^Ethernet/i, 'Eth');

/**
 * Layer bands drawn behind the nodes (ทก. 2.3.4.1). Distribution and Access start
 * taller because that is where most devices go; a band gains a line for every
 * PER_LINE devices and pushes the bands below it down.
 *
 * KEEP IN SYNC with tierBands() in server/src/services/topology.ts, which places the
 * nodes using the same numbers.
 */
const TIER_LABEL_KEY: Record<number, string> = {
  0: 'layerInternet',
  1: 'layerRouter',
  2: 'layerFirewall',
  3: 'layerCore',
  4: 'layerDistribution',
  5: 'layerAccess',
};
const TIER_DEFAULT_LINES: Record<number, number> = { 1: 1, 2: 1, 3: 1, 4: 2, 5: 3 };
const LINE_HEIGHT = 150;
const PER_LINE = 6;
const BANDS_TOP = 10;
// Tier 0: the Internet node the poller keeps (server/src/services/internet-check.ts), only while it exists
const INTERNET_BAND_HEIGHT = 120;

const BAND_PADDING = 16;
/**
 * Bands also grow to hold a node dragged below its band's normal height (frontend only; the
 * server places nodes from the counts alone). When a drag ends, nodes of the layers below are
 * moved down by the same amount (see the mouse-up handler) so they stay inside their own bands.
 */
const tierBands = (nodes: TopologyNode[]) => {
  const counts: Record<number, number> = {};
  const lowest: Record<number, number> = {};
  for (const n of nodes) {
    counts[n.tier] = (counts[n.tier] ?? 0) + 1;
    lowest[n.tier] = Math.max(lowest[n.tier] ?? 0, n.y + NODE_HALF_H * 2 + BAND_PADDING);
  }
  let top = BANDS_TOP;
  const bands: Array<{ tier: number; top: number; height: number; labelKey: string }> = [];
  if ((counts[0] ?? 0) > 0) {
    bands.push({ tier: 0, top, height: INTERNET_BAND_HEIGHT, labelKey: TIER_LABEL_KEY[0] });
    top += INTERNET_BAND_HEIGHT;
  }
  for (const tier of [1, 2, 3, 4, 5]) {
    const lines = Math.max(TIER_DEFAULT_LINES[tier], Math.ceil((counts[tier] ?? 0) / PER_LINE));
    const height = Math.max(lines * LINE_HEIGHT, (lowest[tier] ?? 0) - top);
    bands.push({ tier, top, height, labelKey: TIER_LABEL_KEY[tier] });
    top += height;
  }
  return bands;
};

/**
 * Layer of each node type, top to bottom (ทก. 2.3.4.1):
 * ISP / Internet -> Router -> Firewall -> Core -> Distribution -> Access.
 */
const TIER_BY_TYPE: Record<TopologyNode['type'], TopologyNode['tier']> = {
  // "WAN / Internet" = layer 1 ISP / Internet; routers sit in layer 2
  wan: 0,
  router: 1,
  firewall: 2,
  core_switch: 3,
  dist_switch: 4,
  server: 4,
  edge_ap: 5,
  host_group: 5,
};

export const TopologyPage: React.FC = () => {
  const { t } = useLanguage();
  const { confirmDelete, deleteDialog } = useConfirmDelete();
  const {
    devices,
    portsByDevice,
    topologyNodes,
    topologyLinks,
    updateTopologyNodePosition,
    addTopologyNode,
    deleteTopologyNode,
    toggleSubtreeCollapse,
    connectTopologyLink,
    updateTopologyLink,
    deleteTopologyLink,
    saveTopologyLayout,
    autoLayoutTopology,
  } = useNetworkData();
  const { isAdmin, isEngineer, isViewer } = useAuth();
  const navigate = useNavigate();

  // Cables between the same two devices that are not one EtherChannel (a routed uplink plus a
  // VLAN access cable, say) are drawn side by side instead of on top of each other.
  // The sign follows a fixed direction per pair, so a link saved the other way round lands on the same side.
  const pairShift = useMemo(() => {
    const groups = new Map<string, TopologyLink[]>();
    for (const link of topologyLinks) {
      const key = link.source < link.target ? `${link.source}|${link.target}` : `${link.target}|${link.source}`;
      groups.set(key, [...(groups.get(key) ?? []), link]);
    }
    const shift = new Map<string, number>();
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const sorted = [...group].sort((x, y) => x.id.localeCompare(y.id));
      sorted.forEach((link, index) => {
        const side = link.source < link.target ? 1 : -1;
        shift.set(link.id, (index - (sorted.length - 1) / 2) * PAIR_SPACING * side);
      });
    }
    return shift;
  }, [topologyLinks]);

  // Labels go on the outer side of each cable; with three or more cables two share a side, so the
  // inner one is moved along its cable to keep its text off the outer one's (0 = outermost).
  const pairRank = useMemo(() => {
    const rank = new Map<string, number>();
    const sides = new Map<string, Array<[string, number]>>();
    for (const [id, offset] of pairShift) {
      const link = topologyLinks.find(l => l.id === id);
      if (!link) continue;
      const key = `${link.source < link.target ? link.source : link.target}|${link.source < link.target ? link.target : link.source}|${Math.sign(offset)}`;
      sides.set(key, [...(sides.get(key) ?? []), [id, Math.abs(offset)]]);
    }
    for (const list of sides.values()) {
      list.sort((a, b) => b[1] - a[1]).forEach(([id], index) => rank.set(id, index));
    }
    return rank;
  }, [pairShift, topologyLinks]);

  // Straight cables attach to the edge of the node box that faces the other end, and when several
  // cables use the same edge they are spread along it (ordered by where the other end is) instead of
  // all piling up at the centre. Cables with bends or right-angle routes just start at the box edge.
  const attachPoints = useMemo(() => {
    const byId = new Map(topologyNodes.map(n => [n.id, n]));
    const centre = (n: TopologyNode): TopologyPoint => ({ x: n.x + NODE_HALF_W, y: n.y + NODE_HALF_H });
    type Entry = { linkId: string; end: 'a' | 'b'; key: number };
    const sides = new Map<string, { node: TopologyNode; side: 'top' | 'bottom' | 'left' | 'right'; entries: Entry[] }>();
    for (const link of topologyLinks) {
      if ((link.route && link.route !== 'straight') || (link.points?.length ?? 0) > 0) continue;
      const source = byId.get(link.source);
      const target = byId.get(link.target);
      if (!source || !target || source.id === target.id) continue;
      const ca = centre(source);
      const cb = centre(target);
      const dx = cb.x - ca.x;
      const dy = cb.y - ca.y;
      const length = Math.hypot(dx, dy) || 1;
      // Cables side by side between one pair keep the order of their old sideways offset
      const shift = pairShift.get(link.id) ?? 0;
      const off = { x: (-dy / length) * shift, y: (dx / length) * shift };
      const place = (node: TopologyNode, from: TopologyPoint, other: TopologyPoint, end: 'a' | 'b') => {
        const ox = other.x - from.x;
        const oy = other.y - from.y;
        const side = Math.abs(oy) / NODE_HALF_H >= Math.abs(ox) / NODE_HALF_W ? (oy > 0 ? 'bottom' : 'top') : ox > 0 ? 'right' : 'left';
        const key = (side === 'top' || side === 'bottom' ? other.x + off.x : other.y + off.y) + 0;
        const id = `${node.id}|${side}`;
        const group = sides.get(id) ?? { node, side, entries: [] };
        group.entries.push({ linkId: link.id, end, key });
        sides.set(id, group);
      };
      place(source, ca, cb, 'a');
      place(target, cb, ca, 'b');
    }
    const points = new Map<string, { a?: TopologyPoint; b?: TopologyPoint }>();
    for (const { node, side, entries } of sides.values()) {
      entries.sort((p, q) => p.key - q.key || p.linkId.localeCompare(q.linkId));
      entries.forEach((entry, i) => {
        const f = (i + 1) / (entries.length + 1);
        const point: TopologyPoint =
          side === 'top'
            ? { x: node.x + NODE_HALF_W * 2 * f, y: node.y }
            : side === 'bottom'
              ? { x: node.x + NODE_HALF_W * 2 * f, y: node.y + NODE_HALF_H * 2 }
              : side === 'left'
                ? { x: node.x, y: node.y + NODE_HALF_H * 2 * f }
                : { x: node.x + NODE_HALF_W * 2, y: node.y + NODE_HALF_H * 2 * f };
        points.set(entry.linkId, { ...(points.get(entry.linkId) ?? {}), [entry.end]: point });
      });
    }
    return points;
  }, [topologyNodes, topologyLinks, pairShift]);

  const [editMode, setEditMode] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  // Looked up live so the details card follows drags and disappears when the node is deleted
  const selectedNode = topologyNodes.find(n => n.id === selectedNodeId) ?? null;
  // A node mirrors the status of the inventory device with the same management IP
  const nodeStatus = (node: TopologyNode) => devices.find(d => d.ip === node.ip)?.status ?? node.status;
  const [showAddModal, setShowAddModal] = useState(false);
  // Network discovery over LLDP/CDP (finds devices that are not registered yet)
  const [showDiscovery, setShowDiscovery] = useState(false);
  const [saveSuccessNotice, setSaveSuccessNotice] = useState(false);

  // Dragging state
  const [draggedNodeId, setDraggedNodeId] = useState<string | null>(null);
  const bandsAtDragStart = useRef<ReturnType<typeof tierBands> | null>(null);
  const nodesRef = useRef<TopologyNode[]>([]);
  nodesRef.current = topologyNodes;
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const canvasRef = useRef<HTMLDivElement>(null);

  // Scrollable viewport: drag empty space to pan
  const viewportRef = useRef<HTMLDivElement>(null);
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef({ x: 0, y: 0, scrollLeft: 0, scrollTop: 0 });

  // Canvas grows with the nodes (node card is 176px wide) so everything stays reachable by scrolling
  const CANVAS_MARGIN = 240;
  const canvasSize = {
    width: Math.max(1350, ...topologyNodes.map(n => n.x + 176 + CANVAS_MARGIN)),
    // Tall enough for every layer band, even the empty ones at the bottom
    height: Math.max(
      920,
      ...topologyNodes.map(n => n.y + 160 + CANVAS_MARGIN),
      ...tierBands(topologyNodes).map(b => b.top + b.height + 40)
    ),
  };

  // Cable linking: drag from a node's handle onto another node, or click the handle then click a node.
  // 'press' = mouse still held after grabbing the handle, 'click' = released, waiting for a target click.
  const [linkType, setLinkType] = useState<TopologyLink['linkType']>('fiber_10g');
  // Port names typed into the selected-cable popover (ทก. 2.3.4.3)
  const [portDraft, setPortDraft] = useState<{ linkId: string; sourcePort: string; targetPort: string } | null>(null);
  const [linkDraft, setLinkDraft] = useState<{ sourceId: string; x: number; y: number; phase: 'press' | 'click' } | null>(null);
  const [hoverTargetId, setHoverTargetId] = useState<string | null>(null);
  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(null);
  const [linkNotice, setLinkNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const linkDraftRef = useRef(linkDraft);
  linkDraftRef.current = linkDraft;
  // Bend point being dragged on the selected cable; saved on mouse up
  const [bendDrag, setBendDrag] = useState<{
    linkId: string;
    index: number;
    points: TopologyPoint[];
    moved: boolean;
  } | null>(null);
  const bendDragRef = useRef(bendDrag);
  bendDragRef.current = bendDrag;

  // Add Node Form State
  const [newNode, setNewNode] = useState({
    label: '',
    ip: '',
    tier: 4 as TopologyNode['tier'],
    type: 'dist_switch' as TopologyNode['type'],
    status: 'online' as 'online' | 'warning' | 'offline',
    x: 500,
    y: 500,
    model: 'Catalyst 9200',
  });

  const canEdit = !isViewer && (isAdmin || isEngineer);

  // Window-level mouse listeners while dragging to prevent cursor sticking / leaks
  useEffect(() => {
    if (!draggedNodeId) return;

    const handleWindowMouseMove = (e: MouseEvent) => {
      if (!canvasRef.current) return;
      const rect = canvasRef.current.getBoundingClientRect();
      const mouseX = (e.clientX - rect.left) / zoomLevel;
      const mouseY = (e.clientY - rect.top) / zoomLevel;

      const newX = Math.max(10, Math.round(mouseX - dragOffset.x));
      const newY = Math.max(10, Math.round(mouseY - dragOffset.y));
      updateTopologyNodePosition(draggedNodeId, newX, newY);
    };

    const handleWindowMouseUp = () => {
      // The band of the dragged node grew: push the layers below down by the same amount
      const before = bandsAtDragStart.current;
      const nodes = nodesRef.current;
      const dragged = nodes.find(n => n.id === draggedNodeId);
      if (dragged && before) {
        const prev = before.find(b => b.tier === dragged.tier);
        const now = tierBands(nodes).find(b => b.tier === dragged.tier);
        const growth = prev && now ? now.top + now.height - (prev.top + prev.height) : 0;
        if (growth > 0) {
          for (const n of nodes) if (n.tier > dragged.tier) updateTopologyNodePosition(n.id, n.x, n.y + growth);
        }
      }
      bandsAtDragStart.current = null;
      setDraggedNodeId(null);
    };

    window.addEventListener('mousemove', handleWindowMouseMove);
    window.addEventListener('mouseup', handleWindowMouseUp);

    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove);
      window.removeEventListener('mouseup', handleWindowMouseUp);
    };
  }, [draggedNodeId, dragOffset, zoomLevel, updateTopologyNodePosition]);

  const handleViewportMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || linkDraft) return;
    if ((e.target as HTMLElement).closest('[data-node-id]')) return;
    const vp = viewportRef.current;
    if (!vp) return;
    panStartRef.current = { x: e.clientX, y: e.clientY, scrollLeft: vp.scrollLeft, scrollTop: vp.scrollTop };
    setIsPanning(true);
  };

  useEffect(() => {
    if (!isPanning) return;
    const handleMove = (e: MouseEvent) => {
      const vp = viewportRef.current;
      if (!vp) return;
      const start = panStartRef.current;
      vp.scrollLeft = start.scrollLeft - (e.clientX - start.x);
      vp.scrollTop = start.scrollTop - (e.clientY - start.y);
    };
    const handleUp = () => setIsPanning(false);
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    return () => {
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };
  }, [isPanning]);

  const isBendDragging = bendDrag !== null;
  // Layout effect: listening before the next mouse event, so a quick drag isn't lost
  useLayoutEffect(() => {
    if (!isBendDragging) return;
    const handleMove = (e: MouseEvent) => {
      const drag = bendDragRef.current;
      if (!drag) return;
      const at = toCanvasPoint(e.clientX, e.clientY);
      const points = drag.points.map((p, i) => (i === drag.index ? { x: snap(at.x), y: snap(at.y) } : p));
      setBendDrag({ ...drag, points, moved: true });
    };
    const handleUp = () => {
      const drag = bendDragRef.current;
      setBendDrag(null);
      // A plain click (or the first click of a double-click) on a bend saves nothing
      if (drag?.moved) void updateTopologyLink(drag.linkId, { points: drag.points });
    };
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    return () => {
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBendDragging, zoomLevel]);

  /** Bend points of a cable, using the in-progress drag when there is one. */
  const linkPoints = (link: TopologyLink): TopologyPoint[] =>
    bendDrag?.linkId === link.id ? bendDrag.points : link.points ?? [];

  /** Double-click on a cable: add a bend point there, between the two stops it falls between. */
  const addBendPoint = (link: TopologyLink, a: TopologyPoint, b: TopologyPoint, clientX: number, clientY: number) => {
    const at = toCanvasPoint(clientX, clientY);
    const points = link.points ?? [];
    const stops = [a, ...points, b];
    let index = 0;
    let best = Infinity;
    for (let i = 1; i < stops.length; i++) {
      // Measure against the drawn legs, so a click on an elbow lands in the right gap
      const leg = cablePath(stops[i - 1], stops[i], link.route);
      for (let j = 1; j < leg.length; j++) {
        const d = distanceToSegment(at, leg[j - 1], leg[j]);
        if (d < best) {
          best = d;
          index = i - 1;
        }
      }
    }
    const next = [...points];
    next.splice(index, 0, { x: snap(at.x), y: snap(at.y) });
    void updateTopologyLink(link.id, { points: next });
  };

  const toCanvasPoint = (clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: (clientX - rect.left) / zoomLevel, y: (clientY - rect.top) / zoomLevel };
  };

  const nodeIdAt = (clientX: number, clientY: number) =>
    (document.elementFromPoint(clientX, clientY)?.closest('[data-node-id]') as HTMLElement | null)?.dataset.nodeId ??
    null;

  const showLinkNotice = (ok: boolean, text: string) => {
    setLinkNotice({ ok, text });
    setTimeout(() => setLinkNotice(null), 2500);
  };

  const cancelLinkDraft = () => {
    setLinkDraft(null);
    setHoverTargetId(null);
  };

  const finishLink = async (sourceId: string, targetId: string) => {
    const ok = await connectTopologyLink(sourceId, targetId, linkType);
    showLinkNotice(ok, ok ? t('linkCreated') : t('linkExists'));
    cancelLinkDraft();
  };

  const handleLinkHandleMouseDown = (e: React.MouseEvent, node: TopologyNode) => {
    e.stopPropagation();
    e.preventDefault();
    setSelectedLinkId(null);
    setLinkDraft({ sourceId: node.id, ...toCanvasPoint(e.clientX, e.clientY), phase: 'press' });
  };

  // Window-level listeners while a cable is being drawn
  const isLinking = linkDraft !== null;
  useEffect(() => {
    if (!isLinking) return;

    const handleMove = (e: MouseEvent) => {
      const draft = linkDraftRef.current;
      if (!draft) return;
      setLinkDraft({ ...draft, ...toCanvasPoint(e.clientX, e.clientY) });
      const over = nodeIdAt(e.clientX, e.clientY);
      setHoverTargetId(over && over !== draft.sourceId ? over : null);
    };

    const handleUp = (e: MouseEvent) => {
      const draft = linkDraftRef.current;
      if (!draft) return;
      const targetId = nodeIdAt(e.clientX, e.clientY);
      if (targetId && targetId !== draft.sourceId) {
        finishLink(draft.sourceId, targetId);
      } else if (draft.phase === 'press' && targetId === draft.sourceId) {
        // Released on the source node itself: switch to click-to-pick-target mode
        setLinkDraft({ ...draft, phase: 'click' });
      } else {
        cancelLinkDraft();
      }
    };

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelLinkDraft();
    };

    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
      window.removeEventListener('keydown', handleKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLinking, zoomLevel, linkType, topologyLinks]);

  // Delete / Escape for a selected cable
  useEffect(() => {
    if (!selectedLinkId) return;
    const handleKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        void askDeleteLink(selectedLinkId);
      } else if (e.key === 'Escape') {
        setSelectedLinkId(null);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedLinkId, deleteTopologyLink]);

  /** Typed confirmation before a cable leaves the map (Delete key or the trash button). */
  const askDeleteLink = async (linkId: string) => {
    const link = topologyLinks.find(l => l.id === linkId);
    if (!link) return;
    const end = (nodeId: string, port?: string) => {
      const label = topologyNodes.find(n => n.id === nodeId)?.label ?? nodeId;
      return port ? `${label} (${port})` : label;
    };
    const ok = await confirmDelete({
      title: t('deleteLinkTitle'),
      details: [{ label: t('delLabelLink'), value: `${end(link.source, link.sourcePort)} ↔ ${end(link.target, link.targetPort)}` }],
    });
    if (!ok) return;
    deleteTopologyLink(link.id);
    setSelectedLinkId(null);
  };

  const toggleEditMode = () => {
    // Leaving edit mode ("Done") keeps the dragged positions, so the layout is saved too
    if (editMode) handleSave();
    setEditMode(prev => !prev);
    cancelLinkDraft();
    setSelectedLinkId(null);
  };

  // Handle Drag Start
  const handleMouseDown = (e: React.MouseEvent, node: TopologyNode) => {
    if (linkDraft) {
      // Picking a cable target; the window mouseup listener completes the link
      e.stopPropagation();
      e.preventDefault();
      return;
    }
    setSelectedLinkId(null);
    if (!canEdit || !editMode) {
      setSelectedNodeId(node.id);
      return;
    }
    e.stopPropagation();
    bandsAtDragStart.current = tierBands(topologyNodes);
    setDraggedNodeId(node.id);
    setSelectedNodeId(node.id);

    if (canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const mouseX = (e.clientX - rect.left) / zoomLevel;
      const mouseY = (e.clientY - rect.top) / zoomLevel;
      setDragOffset({
        x: mouseX - node.x,
        y: mouseY - node.y,
      });
    }
  };

  const handleSave = () => {
    saveTopologyLayout();
    setSaveSuccessNotice(true);
    setTimeout(() => setSaveSuccessNotice(false), 2500);
  };

  const handleCreateNode = (e: React.FormEvent) => {
    e.preventDefault();
    // Drop the new node in the middle of what is currently visible
    const vp = viewportRef.current;
    const position = vp
      ? {
          x: Math.max(10, Math.round((vp.scrollLeft + vp.clientWidth / 2) / zoomLevel - 88)),
          y: Math.max(10, Math.round((vp.scrollTop + vp.clientHeight / 2) / zoomLevel - 35)),
        }
      : {};
    addTopologyNode({ ...newNode, ...position });
    setShowAddModal(false);
    setNewNode({
      label: '',
      ip: '',
      tier: 4,
      type: 'dist_switch',
      status: 'online',
      x: 500,
      y: 500,
      model: 'Catalyst 9200',
    });
  };

  const getNodeIcon = (type: TopologyNode['type']) => {
    switch (type) {
      case 'router':
        return <Router className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />;
      case 'wan':
        return <Cloud className="w-5 h-5 text-blue-600 dark:text-blue-400" />;
      case 'firewall':
        return <Shield className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />;
      case 'core_switch':
        return <Server className="w-5 h-5 text-cyan-600 dark:text-cyan-400" />;
      case 'dist_switch':
        return <Layers className="w-5 h-5 text-purple-600 dark:text-purple-400" />;
      case 'edge_ap':
        // Access layer switch
        return <Network className="w-5 h-5 text-amber-600 dark:text-amber-400" />;
      case 'host_group':
        return <Users className="w-5 h-5 text-slate-500 dark:text-slate-300" />;
      case 'server':
        return <Server className="w-5 h-5 text-rose-600 dark:text-rose-400" />;
      default:
        return <Server className="w-5 h-5 text-cyan-600 dark:text-cyan-400" />;
    }
  };

  const cableTypes: { value: TopologyLink['linkType']; label: string; color: string }[] = [
    { value: 'fiber_40g', label: '40G Fiber', color: '#06b6d4' },
    { value: 'fiber_10g', label: '10G Fiber', color: '#0ea5e9' },
    { value: 'copper_1g', label: '1G Copper', color: '#3b82f6' },
    { value: 'trunk', label: 'Trunk', color: '#a855f7' },
  ];
  const routeOptions: { value: NonNullable<TopologyLink['route']>; labelKey: string; glyph: string }[] = [
    { value: 'straight', labelKey: 'linkRouteStraight', glyph: '╲' },
    { value: 'hv', labelKey: 'linkRouteHv', glyph: '┐' },
    { value: 'vh', labelKey: 'linkRouteVh', glyph: '└' },
  ];
  const getLinkColor = (link: Pick<TopologyLink, 'linkType'> & { status?: TopologyLink['status'] }) =>
    link.status === 'down'
      ? '#f43f5e'
      : link.status === 'degraded'
      ? '#f59e0b'
      : cableTypes.find(c => c.value === link.linkType)?.color ?? '#3b82f6';

  const nodeCenter = (node: TopologyNode) => ({ x: node.x + NODE_HALF_W, y: node.y + NODE_HALF_H });

  const getNodeBorder = (node: TopologyNode) => {
    if (hoverTargetId === node.id) return 'ring-4 ring-emerald-400 border-emerald-500 shadow-lg';
    if (linkDraft?.sourceId === node.id) return 'ring-2 ring-cyan-500 border-cyan-500';
    const isSearched =
      searchQuery &&
      (node.label.toLowerCase().includes(searchQuery.toLowerCase()) || node.ip.includes(searchQuery));
    if (isSearched) return 'ring-4 ring-cyan-400 shadow-lg shadow-cyan-500/50';
    if (selectedNode?.id === node.id) return 'ring-2 ring-cyan-500 shadow-md';
    if (nodeStatus(node) === 'warning') return 'border-amber-500';
    if (nodeStatus(node) === 'offline') return 'border-rose-500';
    return 'border-slate-200 dark:border-slate-700 hover:border-cyan-500';
  };

  return (
    <div className="space-y-4">
      {deleteDialog}
      {/* Top Header & Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2.5">
            <GitFork className="w-6 h-6 text-cyan-500" />
            {t('interactiveTopology')}
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Drag empty space to pan · Scroll to explore · Collapsible client subtrees
          </p>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {/* Node Search Bar */}
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder={t('searchNode')}
              className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-cyan-500 w-44"
            />
          </div>

          {/* Zoom controls */}
          <div className="flex items-center bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 p-0.5">
            <button
              onClick={() => setZoomLevel(prev => Math.min(1.5, prev + 0.1))}
              title={t('zoomIn')}
              className="p-1.5 text-slate-600 dark:text-slate-400 hover:text-white"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] font-mono px-1.5 text-slate-500">
              {Math.round(zoomLevel * 100)}%
            </span>
            <button
              onClick={() => setZoomLevel(prev => Math.max(0.6, prev - 0.1))}
              title={t('zoomOut')}
              className="p-1.5 text-slate-600 dark:text-slate-400 hover:text-white"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setZoomLevel(1)}
              title={t('resetView')}
              className="p-1.5 text-slate-600 dark:text-slate-400 hover:text-white border-l border-slate-200 dark:border-slate-800"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Edit Mode Toggle (Admin & Engineer Only) */}
          {canEdit && (
            <>
              <button
                onClick={() => setShowDiscovery(true)}
                title={t('discoverHint')}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-cyan-500"
              >
                <Radar className="w-3.5 h-3.5" />
                <span>{t('discoverButton')}</span>
              </button>
              <button
                onClick={toggleEditMode}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-semibold transition-all ${
                  editMode
                    ? 'bg-cyan-600 hover:bg-cyan-500 text-white shadow-xs'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-cyan-500'
                }`}
              >
                {editMode ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Move className="w-3.5 h-3.5" />}
                <span>{editMode ? t('exitEditMode') : t('editMode')}</span>
              </button>

              {editMode && (
                <>
                  <button
                    onClick={async () => {
                      const result = await autoLayoutTopology();
                      showLinkNotice(result.success, result.success ? t('layoutArranged') : result.error ?? t('layoutArranged'));
                    }}
                    title={t('arrangeByLayerHint')}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:border-cyan-500 font-semibold transition-all"
                  >
                    <Layers className="w-3.5 h-3.5" />
                    <span>{t('arrangeByLayer')}</span>
                  </button>
                  <button
                    onClick={() => setShowAddModal(true)}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold transition-all"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{t('addNode')}</span>
                  </button>

                  {/* Cable type used for newly drawn links */}
                  <div
                    className="flex items-center gap-0.5 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 p-0.5"
                    title={t('cableType')}
                  >
                    <LinkIcon className="w-3.5 h-3.5 mx-1.5 text-slate-400" />
                    {cableTypes.map(c => (
                      <button
                        key={c.value}
                        onClick={() => setLinkType(c.value)}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md font-semibold transition-colors ${
                          linkType === c.value
                            ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white'
                            : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        <span className="w-2.5 h-0.5 rounded-full" style={{ backgroundColor: c.color }}></span>
                        {c.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* Save Layout Success Banner */}
      {saveSuccessNotice && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          <span>{t('layoutSaved')}</span>
        </div>
      )}

      {/* Cable linking hint / result */}
      {editMode && canEdit && (
        <div
          className={`px-3 py-2 rounded-lg border text-xs flex items-center gap-2 ${
            linkNotice
              ? linkNotice.ok
                ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300'
              : 'bg-cyan-50 dark:bg-cyan-950/30 border-cyan-200 dark:border-cyan-900 text-cyan-800 dark:text-cyan-300'
          }`}
        >
          {linkNotice ? (
            linkNotice.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />
          ) : (
            <Info className="w-4 h-4 shrink-0" />
          )}
          <span>
            {linkNotice ? linkNotice.text : linkDraft?.phase === 'click' ? t('linkPickTarget') : t('linkHint')}
          </span>
        </div>
      )}

      {/* Main Canvas Viewport */}
      <div
        ref={viewportRef}
        onMouseDown={handleViewportMouseDown}
        className={`bg-slate-50 dark:bg-slate-950 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm dark:shadow-2xl overflow-auto relative h-[75vh] min-h-[480px] select-none ${
          isPanning ? 'cursor-grabbing' : 'cursor-grab'
        }`}
      >
        {/* Sizer: gives the scaled canvas its real scrollable footprint */}
        <div style={{ width: canvasSize.width * zoomLevel, height: canvasSize.height * zoomLevel }} className="relative">
        {/* Scaled Interactive Canvas Area */}
        <div
          ref={canvasRef}
          style={{
            transform: `scale(${zoomLevel})`,
            transformOrigin: 'top left',
            width: `${canvasSize.width}px`,
            height: `${canvasSize.height}px`,
          }}
          className="absolute top-0 left-0"
          onMouseDown={() => setSelectedLinkId(null)}
        >
          {/* Layer bands: ISP / Internet -> Router -> Firewall -> Core -> Distribution -> Access (ทก. 2.3.4.1) */}
          {tierBands(topologyNodes).map((row, i) => (
            <div
              key={row.tier}
              style={{ top: `${row.top}px`, height: `${row.height}px` }}
              className={`absolute left-0 right-0 pointer-events-none border-t border-dashed border-slate-200 dark:border-slate-800 ${
                i % 2 === 0 ? 'bg-slate-100/40 dark:bg-slate-900/30' : ''
              }`}
            >
              <span className="absolute left-3 top-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-600">
                {/* Shown 1-6: the ISP / Internet band is layer 1, so stored tier + 1 (ทก. 2.3.4.1 order) */}
                {row.tier + 1}. {t(row.labelKey)}
              </span>
            </div>
          ))}

          {/* Render SVG Topology Links */}
          <svg className="absolute inset-0 w-full h-full pointer-events-none z-0">
            {topologyLinks.map(link => {
              const sourceNode = topologyNodes.find(n => n.id === link.source);
              const targetNode = topologyNodes.find(n => n.id === link.target);
              if (!sourceNode || !targetNode) return null;

              const isDegraded = link.status === 'degraded' || link.status === 'down';
              const isSelected = selectedLinkId === link.id;
              const a = nodeCenter(sourceNode);
              const b = nodeCenter(targetNode);
              const bends = linkPoints(link);
              const spread = attachPoints.get(link.id);
              const straightCable = (!link.route || link.route === 'straight') && bends.length === 0 && spread?.a && spread?.b;
              let path: TopologyPoint[];
              if (straightCable && spread?.a && spread?.b) {
                path = [spread.a, spread.b];
              } else {
                // Starts and ends at the edge of the boxes, along the first / last leg
                const raw = cablePath(a, b, link.route, bends);
                const edged = [...raw];
                edged[0] = edgePoint(a, raw[1]);
                edged[edged.length - 1] = edgePoint(b, raw[raw.length - 2]);
                path = offsetPath(edged, pairShift.get(link.id) ?? 0);
              }
              const pathPoints = path.map(p => `${p.x},${p.y}`).join(' ');
              const middle = longestLegMiddle(path);
              const members = Math.max(1, link.members ?? 1);
              const baseWidth = link.linkType === 'fiber_40g' ? 3 : 2;
              // Port labels sit near their own end of the cable, so it reads "Te1/0/1 ---- Gi1/0/48".
              // Measured from where the cable leaves the node box (176 x 54, see NODE_HALF_W), not
              // as a fraction of the cable, so a short vertical cable doesn't push them onto the box.
              // With bends, the label goes on the first leg that leaves the box, not on a leg hidden under it.
              const portLabelAt = (route: TopologyPoint[], center: TopologyPoint) => {
                const end = center;
                const inBox = (p: TopologyPoint) => Math.abs(p.x - end.x) <= NODE_HALF_W && Math.abs(p.y - end.y) <= NODE_HALF_H;
                let i = 1;
                while (i < route.length - 1 && inBox(route[i])) i++;
                const from = route[i - 1];
                const to = route[i];
                const dx = to.x - from.x;
                const dy = to.y - from.y;
                const length = Math.hypot(dx, dy) || 1;
                const ux = dx / length;
                const uy = dy / length;
                const exitX = ux > 0 ? (end.x + NODE_HALF_W - from.x) / ux : ux < 0 ? (end.x - NODE_HALF_W - from.x) / ux : Infinity;
                const exitY = uy > 0 ? (end.y + NODE_HALF_H - from.y) / uy : uy < 0 ? (end.y - NODE_HALF_H - from.y) / uy : Infinity;
                const exit = Math.max(0, Math.min(exitX, exitY));
                // A short drop into the box after a bend may take the label further along (up to 60%)
                const share = route.length > 2 ? 0.6 : 0.45;
                const distance = i === 1 ? Math.min(exit + 18, length * share) : Math.min(exit + 18, exit + (length - exit) * share);
                // A cable heading left gets its label on the left of the point, clear of the node box
                return { x: from.x + ux * distance, y: from.y + uy * distance, leftward: ux < -0.5, nx: -uy, ny: ux, ux, uy };
              };
              const sourceLabel = portLabelAt(path, a);
              const targetLabel = portLabelAt([...path].reverse(), b);
              // Cables drawn side by side put their labels on the outer side, away from the neighbour,
              // so the text of one cable never lands on the other. The target label is measured from the
              // far end, so its normal points the other way round.
              const shiftSign = Math.sign(pairShift.get(link.id) ?? 0);
              const LABEL_GAP = 7;
              const rank = pairRank.get(link.id) ?? 0;
              const STAGGER = 12;
              // The name is written along the cable (rotated, kept upright), starting just outside the node box
              // and sitting beside the line. Cables side by side put it on their outer side; a lone cable puts it above.
              const placeLabel = (label: typeof sourceLabel, side: number, text: string) => {
                const half = (text.length * 5.4) / 2;
                const cx = label.x + label.ux * (half - 2) + label.ux * rank * STAGGER;
                const cy = label.y + label.uy * (half - 2) + label.uy * rank * STAGGER;
                let angle = (Math.atan2(label.uy, label.ux) * 180) / Math.PI;
                if (angle > 90) angle -= 180;
                if (angle <= -90) angle += 180;
                // Normal of the text's own "up" direction after the flip above
                const rad = (angle * Math.PI) / 180;
                const upX = Math.sin(rad);
                const upY = -Math.cos(rad);
                // side: +1 = along label normal (nx,ny); 0 = above the cable
                let sign = 1;
                if (side !== 0) sign = (label.nx * side * upX + label.ny * side * upY) >= 0 ? 1 : -1;
                const off = side === 0 ? 7 : LABEL_GAP;
                return { x: cx + upX * sign * off, y: cy + upY * sign * off, angle };
              };
              const sourcePlace = placeLabel(sourceLabel, shiftSign, shortIfName(link.sourcePort ?? ''));
              const targetPlace = placeLabel(targetLabel, -shiftSign, shortIfName(link.targetPort ?? ''));
              const legAngle = (longestLegAngle(path) * Math.PI) / 180;
              const badgeSide = shiftSign === 0 || members > 1 ? 0 : shiftSign;
              const badgeX = middle.x + -Math.sin(legAngle) * badgeSide * 12 + Math.cos(legAngle) * rank * STAGGER;
              const badgeY = middle.y + Math.cos(legAngle) * badgeSide * 12 + Math.sin(legAngle) * rank * STAGGER;
              const badgeAnchor = badgeSide === 0 || Math.abs(Math.sin(legAngle)) < 0.2 ? 'middle' : -Math.sin(legAngle) * badgeSide > 0 ? 'start' : 'end';

              return (
                <g key={link.id}>
                  {members > 1 ? (
                    <>
                      {/* EtherChannel: one line per bundled cable, with a ring across them as on paper diagrams */}
                      {Array.from({ length: members }, (_, k) => (
                        <polyline
                          key={k}
                          points={offsetPath(path, (k - (members - 1) / 2) * MEMBER_SPACING)
                            .map(p => `${p.x},${p.y}`)
                            .join(' ')}
                          fill="none"
                          stroke={getLinkColor(link)}
                          strokeWidth={isSelected ? 2 : 1.25}
                          strokeDasharray={isDegraded ? '5,5' : 'none'}
                          strokeLinejoin="miter"
                          opacity={isSelected ? 1 : 0.8}
                        />
                      ))}
                      <ellipse
                        cx={middle.x}
                        cy={middle.y}
                        rx={5}
                        ry={((members - 1) * MEMBER_SPACING) / 2 + 6}
                        transform={`rotate(${longestLegAngle(path)} ${middle.x} ${middle.y})`}
                        fill="none"
                        stroke={getLinkColor(link)}
                        strokeWidth={1.5}
                      >
                        <title>{`EtherChannel × ${members}`}</title>
                      </ellipse>
                    </>
                  ) : (
                    <polyline
                      points={pathPoints}
                      fill="none"
                      stroke={getLinkColor(link)}
                      strokeWidth={isSelected ? baseWidth + 3 : baseWidth}
                      strokeDasharray={isDegraded ? '5,5' : 'none'}
                      strokeLinejoin="round"
                      opacity={isSelected ? 1 : 0.7}
                    />
                  )}
                  {/* Wide invisible hit area so cables are easy to click in edit mode */}
                  {editMode && canEdit && !linkDraft && (
                    <polyline
                      points={pathPoints}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={14 + (members - 1) * MEMBER_SPACING}
                      style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
                      onMouseDown={e => {
                        e.stopPropagation();
                        setSelectedLinkId(link.id);
                      }}
                      onDoubleClick={e => {
                        e.stopPropagation();
                        addBendPoint(link, a, b, e.clientX, e.clientY);
                      }}
                    >
                      <title>{t('linkBendHint')}</title>
                    </polyline>
                  )}
                  {/* Bend point handles on the selected cable: drag to move, double-click to remove */}
                  {editMode &&
                    canEdit &&
                    isSelected &&
                    bends.map((p, index) => (
                      <circle
                        key={index}
                        cx={p.x}
                        cy={p.y}
                        r={6}
                        className="fill-white dark:fill-slate-900"
                        stroke={getLinkColor(link)}
                        strokeWidth={2}
                        style={{ pointerEvents: 'all', cursor: 'move' }}
                        onMouseDown={e => {
                          e.stopPropagation();
                          setBendDrag({ linkId: link.id, index, points: bends, moved: false });
                        }}
                        onDoubleClick={e => {
                          e.stopPropagation();
                          void updateTopologyLink(link.id, { points: bends.filter((_, i) => i !== index) });
                        }}
                      />
                    ))}
                  {/* Speed Badge along link midpoint */}
                  <text
                    x={badgeSide === 0 ? middle.x : badgeX}
                    y={members > 1 ? middle.y - ((members - 1) * MEMBER_SPACING) / 2 - 10 : badgeSide === 0 ? middle.y - 5 : badgeY}
                    className="fill-slate-500 dark:fill-slate-400"
                    fontSize="9"
                    fontFamily="monospace"
                    dominantBaseline={badgeSide === 0 ? undefined : 'middle'}
                    textAnchor={badgeAnchor}
                  >
                    {members > 1 ? `${members} × ${link.speed}` : link.speed}
                  </text>
                  {link.sourcePort && (
                    <text
                      x={sourcePlace.x}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      y={sourcePlace.y}
                      transform={`rotate(${sourcePlace.angle} ${sourcePlace.x} ${sourcePlace.y})`}
                      className="fill-cyan-700 dark:fill-cyan-300"
                      fontSize="9"
                      fontWeight="600"
                      fontFamily="monospace"
                    >
                      {shortIfName(link.sourcePort)}
                    </text>
                  )}
                  {link.targetPort && (
                    <text
                      x={targetPlace.x}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      y={targetPlace.y}
                      transform={`rotate(${targetPlace.angle} ${targetPlace.x} ${targetPlace.y})`}
                      className="fill-cyan-700 dark:fill-cyan-300"
                      fontSize="9"
                      fontWeight="600"
                      fontFamily="monospace"
                    >
                      {shortIfName(link.targetPort)}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Cable being drawn */}
            {linkDraft &&
              (() => {
                const source = topologyNodes.find(n => n.id === linkDraft.sourceId);
                if (!source) return null;
                const a = nodeCenter(source);
                const hoverNode = topologyNodes.find(n => n.id === hoverTargetId);
                const b = hoverNode ? nodeCenter(hoverNode) : linkDraft;
                return (
                  <line
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={getLinkColor({ linkType })}
                    strokeWidth={3}
                    strokeDasharray="6,4"
                    strokeLinecap="round"
                  />
                );
              })()}
          </svg>

          {/* Selected cable actions */}
          {editMode &&
            canEdit &&
            selectedLinkId &&
            (() => {
              const link = topologyLinks.find(l => l.id === selectedLinkId);
              const s = link && topologyNodes.find(n => n.id === link.source);
              const d = link && topologyNodes.find(n => n.id === link.target);
              if (!link || !s || !d) return null;
              const middle = longestLegMiddle(cablePath(nodeCenter(s), nodeCenter(d), link.route, linkPoints(link)));
              const draft =
                portDraft?.linkId === link.id
                  ? portDraft
                  : { linkId: link.id, sourcePort: link.sourcePort ?? '', targetPort: link.targetPort ?? '' };
              const portsChanged =
                draft.sourcePort.trim() !== (link.sourcePort ?? '') || draft.targetPort.trim() !== (link.targetPort ?? '');
              const savePorts = async () => {
                const result = await updateTopologyLink(link.id, {
                  sourcePort: draft.sourcePort.trim(),
                  targetPort: draft.targetPort.trim(),
                });
                showLinkNotice(result.success, result.success ? t('linkPortsSaved') : result.error ?? t('linkPortsSaved'));
                if (result.success) setPortDraft(null);
              };
              return (
                <div
                  onMouseDown={e => e.stopPropagation()}
                  style={{ left: `${middle.x}px`, top: `${middle.y + 10}px` }}
                  className="absolute -translate-x-1/2 z-30 flex flex-col gap-1 p-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg text-[11px]"
                >
                  {/* Interface at each end of the cable */}
                  <div className="flex items-center gap-1 px-1 pt-0.5">
                    <input
                      value={draft.sourcePort}
                      onChange={e => setPortDraft({ ...draft, sourcePort: e.target.value })}
                      placeholder={`${s.label} ${t('linkPortPlaceholder')}`}
                      title={s.label}
                      className="w-32 px-1.5 py-1 rounded bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono text-[10px] text-slate-800 dark:text-slate-200"
                    />
                    <span className="text-slate-400">↔</span>
                    <input
                      value={draft.targetPort}
                      onChange={e => setPortDraft({ ...draft, targetPort: e.target.value })}
                      placeholder={`${d.label} ${t('linkPortPlaceholder')}`}
                      title={d.label}
                      className="w-32 px-1.5 py-1 rounded bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-mono text-[10px] text-slate-800 dark:text-slate-200"
                    />
                    <button
                      onClick={savePorts}
                      disabled={!portsChanged}
                      className="px-2 py-1 rounded-md bg-cyan-600 text-white font-semibold disabled:opacity-40"
                    >
                      {t('save')}
                    </button>
                  </div>
                  {link.discovered && (
                    <span className="px-1.5 text-[10px] text-emerald-600 dark:text-emerald-400">{t('linkPortsDiscovered')}</span>
                  )}
                  {/* How the cable is drawn: straight, or right-angle bends (ทก. 2.3.4.1) */}
                  <div className="flex items-center gap-0.5 border-b border-slate-100 dark:border-slate-800 pb-1">
                    {routeOptions.map(r => (
                      <button
                        key={r.value}
                        onClick={() => updateTopologyLink(link.id, { route: r.value })}
                        title={t(r.labelKey)}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md font-semibold whitespace-nowrap ${
                          (link.route ?? 'straight') === r.value
                            ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white'
                            : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        <span className="font-mono">{r.glyph}</span>
                        {t(r.labelKey)}
                      </button>
                    ))}
                    {(link.points?.length ?? 0) > 0 && (
                      <button
                        onClick={() => updateTopologyLink(link.id, { points: [] })}
                        className="px-2 py-1 rounded-md font-semibold whitespace-nowrap text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
                      >
                        {t('linkBendClear')}
                      </button>
                    )}
                  </div>
                  <span className="px-1.5 text-[10px] text-slate-400">{t('linkBendHint')}</span>
                  {/* EtherChannel / LACP: number of physical cables in this link */}
                  <div className="flex items-center gap-1 px-1 border-b border-slate-100 dark:border-slate-800 pb-1">
                    <span className="font-semibold text-slate-600 dark:text-slate-300">{t('linkMembers')}</span>
                    <button
                      onClick={() => updateTopologyLink(link.id, { members: Math.max(1, (link.members ?? 1) - 1) })}
                      disabled={(link.members ?? 1) <= 1}
                      className="w-6 h-6 rounded-md bg-slate-100 dark:bg-slate-800 font-bold disabled:opacity-40"
                    >
                      −
                    </button>
                    <span className="w-5 text-center font-mono font-semibold">{link.members ?? 1}</span>
                    <button
                      onClick={() => updateTopologyLink(link.id, { members: Math.min(8, (link.members ?? 1) + 1) })}
                      disabled={(link.members ?? 1) >= 8}
                      className="w-6 h-6 rounded-md bg-slate-100 dark:bg-slate-800 font-bold disabled:opacity-40"
                    >
                      +
                    </button>
                    <span className="text-[10px] text-slate-400">{t('linkMembersHint')}</span>
                  </div>
                  <div className="flex items-center gap-0.5">
                  {cableTypes.map(c => (
                    <button
                      key={c.value}
                      onClick={() => updateTopologyLink(link.id, { linkType: c.value })}
                      className={`flex items-center gap-1 px-2 py-1 rounded-md font-semibold whitespace-nowrap ${
                        link.linkType === c.value
                          ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      <span className="w-2.5 h-0.5 rounded-full" style={{ backgroundColor: c.color }}></span>
                      {c.label}
                    </button>
                  ))}
                  <button
                    onClick={() => void askDeleteLink(link.id)}
                    title={t('deleteLink')}
                    className="ml-0.5 p-1.5 rounded-md text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 border-l border-slate-200 dark:border-slate-700"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                  </div>
                </div>
              );
            })()}

          {/* Render Topology Nodes */}
          {topologyNodes.map(node => {
            const isGroup = node.type === 'host_group';
            return (
              <div
                key={node.id}
                data-node-id={node.id}
                onMouseDown={e => handleMouseDown(e, node)}
                style={{
                  left: `${node.x}px`,
                  top: `${node.y}px`,
                  cursor: linkDraft ? 'crosshair' : editMode && canEdit ? 'grab' : 'pointer',
                }}
                className={`absolute w-44 ${isGroup ? '' : 'h-[54px]'} rounded-xl bg-white/95 dark:bg-slate-900/95 border p-2.5 shadow-xs transition-shadow z-10 ${getNodeBorder(
                  node
                )}`}
              >
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-2">
                    <div className="p-1 rounded-md bg-slate-100 dark:bg-slate-800">{getNodeIcon(node.type)}</div>
                    <div className="min-w-0">
                      <div className="font-semibold text-xs text-slate-900 dark:text-white truncate max-w-[100px]" title={node.label}>
                        {node.label}
                      </div>
                      <div className="text-[10px] text-cyan-600 dark:text-cyan-400 font-mono">{node.ip}</div>
                    </div>
                  </div>
                  <span
                    className={`w-2 h-2 rounded-full mt-1 ${
                      nodeStatus(node) === 'online'
                        ? 'bg-emerald-500 shadow-xs shadow-emerald-500'
                        : nodeStatus(node) === 'warning'
                        ? 'bg-amber-500 animate-pulse'
                        : 'bg-rose-500'
                    }`}
                  ></span>
                </div>

                {/* Collapsible Subtree for Scalability (200-300 devices handling) */}
                {isGroup && (
                  <div className="mt-2 pt-2 border-t border-slate-200 dark:border-slate-800 text-[10px]">
                    <button
                      onClick={e => {
                        e.stopPropagation();
                        toggleSubtreeCollapse(node.id);
                      }}
                      className="w-full flex items-center justify-between text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white font-mono"
                    >
                      <span className="font-bold text-cyan-600 dark:text-cyan-400">+{node.groupCount} Nodes</span>
                      {node.isCollapsed ? (
                        <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                      ) : (
                        <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
                      )}
                    </button>

                    {!node.isCollapsed && node.subClients && (
                      <div className="mt-1.5 space-y-1 text-[9px] text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-950 p-1.5 rounded">
                        {node.subClients.map((sub, i) => (
                          <div key={i} className="truncate">
                            • {sub}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Cable connector handle: drag onto another node, or click then click a node */}
                {editMode && canEdit && (
                  <div
                    onMouseDown={e => handleLinkHandleMouseDown(e, node)}
                    title={t('connectCable')}
                    className="absolute left-1/2 -bottom-2.5 -translate-x-1/2 w-5 h-5 rounded-full bg-white dark:bg-slate-900 border-2 flex items-center justify-center cursor-crosshair shadow-sm hover:scale-125 transition-transform"
                    style={{ borderColor: getLinkColor({ linkType }) }}
                  >
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: getLinkColor({ linkType }) }}></span>
                  </div>
                )}

                {/* Delete Node in Edit Mode */}
                {editMode && canEdit && (
                  <button
                    onClick={async e => {
                      e.stopPropagation();
                      const ok = await confirmDelete({
                        title: t('deleteNodeTitle'),
                        // The poller keeps the Internet node: deleting it switches the check off
                        message: node.id === 'node-internet' ? t('deleteInternetNodeBody') : t('deleteNodeBody'),
                        details: [
                          { label: t('delLabelName'), value: node.label },
                          { label: 'IP', value: node.ip || '—' },
                        ],
                      });
                      if (ok) deleteTopologyNode(node.id);
                    }}
                    className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-rose-600 text-white flex items-center justify-center text-xs shadow-md hover:bg-rose-500"
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>
        </div>
      </div>

      {/* Selected Node Details Card */}
      {selectedNode && (() => {
        // Topology labels differ from inventory names, so match the switch by management IP
        const portSwitch = devices.find(d => d.ip === selectedNode.ip && portsByDevice[d.id]?.length);
        return (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-slate-100 dark:bg-slate-800">
              {getNodeIcon(selectedNode.type)}
            </div>
            <div>
              <div className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <span>{selectedNode.label}</span>
              </div>
              <div className="text-slate-500 font-mono mt-0.5">
                IP: {selectedNode.ip} · Status:{' '}
                <span
                  className={`font-semibold ${
                    nodeStatus(selectedNode) === 'online'
                      ? 'text-emerald-500'
                      : nodeStatus(selectedNode) === 'warning'
                      ? 'text-amber-500'
                      : 'text-rose-500'
                  }`}
                >
                  {nodeStatus(selectedNode).toUpperCase()}
                </span>
                {selectedNode.model && ` · Model: ${selectedNode.model}`}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {portSwitch && !isViewer && (
              <button
                onClick={() => navigate(`/ports?device=${encodeURIComponent(portSwitch.id)}`)}
                title={`${portSwitch.name} (${portSwitch.ip})`}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold transition-colors"
              >
                <Network className="w-3.5 h-3.5" />
                <span>{t('viewSwitchPorts')}</span>
              </button>
            )}
            <button
              onClick={() => setSelectedNodeId(null)}
              className="px-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-semibold"
            >
              Close Info
            </button>
          </div>
        </div>
        );
      })()}

      {showDiscovery && (
        <DiscoveryModal
          onClose={() => setShowDiscovery(false)}
          onAdded={count => showLinkNotice(true, t('discoverAdded').replace('{n}', String(count)))}
        />
      )}

      {/* Modal: Add Node */}
      {showAddModal && (
        <div className="fixed inset-0 bg-slate-900/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl">
            <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Plus className="w-5 h-5 text-cyan-500" />
                {t('addNode')}
              </h3>
              <button
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateNode} className="space-y-3.5 text-xs">
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Node Label</label>
                <input
                  type="text"
                  required
                  value={newNode.label}
                  onChange={e => setNewNode({ ...newNode, label: e.target.value })}
                  placeholder="e.g. Edge-SW-Library"
                  className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-2 text-slate-900 dark:text-white focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">{t('ipAddress')}</label>
                  <input
                    type="text"
                    required
                    value={newNode.ip}
                    onChange={e => setNewNode({ ...newNode, ip: e.target.value })}
                    placeholder="10.10.10.90"
                    className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-2 text-slate-900 dark:text-white font-mono focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">Device Type</label>
                  <select
                    value={newNode.type}
                    onChange={e => {
                      const type = e.target.value as TopologyNode['type'];
                      setNewNode({ ...newNode, type, tier: TIER_BY_TYPE[type] });
                    }}
                    className="w-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-2 text-slate-900 dark:text-white focus:outline-none"
                  >
                    <option value="wan">WAN / Internet</option>
                    <option value="router">Router</option>
                    <option value="firewall">Firewall</option>
                    <option value="core_switch">Core Switch</option>
                    <option value="dist_switch">Distribution Switch</option>
                    <option value="edge_ap">Access Switch</option>
                    <option value="server">Server</option>
                    <option value="host_group">Host Group</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold"
                >
                  {t('cancel')}
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold"
                >
                  {t('save')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
