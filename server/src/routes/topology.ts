import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import {
  authorOf,
  HttpError,
  requireAuth,
  requirePermission,
  type AuthedRequest,
} from '../middleware/auth.js';
import { uid } from '../utils/id.js';
import { serializeTopologyLink, serializeTopologyNode } from '../services/serialize.js';
import { LINK_SPEED_LABEL, LINK_TYPES, layoutTiers, withInternetBandShift } from '../services/topology.js';
import { INTERNET_NODE_ID, switchInternetCheckOff } from '../services/internet-check.js';
import { events } from '../services/events.js';
import { nowTimestamp } from '../utils/time.js';
import { discoverNetwork, DiscoveryBusyError } from '../services/discovery.js';

export const topologyRouter = Router();

// Everyone can look at the map; only canEditTopology may change it
topologyRouter.use(requireAuth);
const canEdit = requirePermission('canEditTopology');

const NODE_TYPES = [
  'wan',
  'router',
  'firewall',
  'core_switch',
  'dist_switch',
  'edge_ap',
  'host_group',
  'server',
] as const;

/** Interface name at one end of a link, e.g. Gi1/0/48, or an EtherChannel's members "Gi3/41,Gi3/43". Blank clears it. */
const portName = z.string().trim().max(200).optional();

/** How a cable is drawn: straight line, or right-angle bends going horizontal / vertical first. */
const LINK_ROUTES = ['straight', 'hv', 'vh'] as const;
/** Bend points the cable passes through, in canvas pixels. */
const linkPoints = z
  .array(z.object({ x: z.number().finite().min(0).max(20000), y: z.number().finite().min(0).max(20000) }))
  .max(20)
  .optional();

topologyRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const [nodes, links] = await Promise.all([
      prisma.topologyNode.findMany({ orderBy: [{ tier: 'asc' }, { x: 'asc' }] }),
      prisma.topologyLink.findMany(),
    ]);
    res.json({ nodes: nodes.map(serializeTopologyNode), links: links.map(serializeTopologyLink) });
  })
);

// ---------------------------------------------------------------- nodes

topologyRouter.post(
  '/nodes',
  canEdit,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      label: z.string().trim().min(1).max(120),
      ip: z.string().trim().max(60).optional(),
      // 0 = ISP / Internet (shown as layer 1), 5 = Access
      tier: z.number().int().min(0).max(5),
      type: z.enum(NODE_TYPES),
      status: z.enum(['online', 'warning', 'offline']).optional(),
      x: z.number(),
      y: z.number(),
      groupCount: z.number().int().optional(),
      model: z.string().trim().max(160).optional(),
      deviceId: z.string().optional(),
    });
    const input = schema.parse(req.body);

    if (input.deviceId) {
      const device = await prisma.device.findUnique({ where: { id: input.deviceId } });
      if (!device) throw new HttpError(404, 'Device not found', 'NOT_FOUND');
    }

    let node!: Awaited<ReturnType<typeof prisma.topologyNode.create>>;
    await withInternetBandShift(async () => {
      node = await prisma.topologyNode.create({
        data: {
          id: uid('node'),
          label: input.label,
          ip: input.ip ?? '',
          tier: input.tier,
          type: input.type,
          status: input.status ?? 'online',
          x: input.x,
          y: input.y,
          groupCount: input.groupCount,
          model: input.model,
          deviceId: input.deviceId,
        },
      });
    });
    res.status(201).json(serializeTopologyNode(node));
  })
);

topologyRouter.patch(
  '/nodes/:id',
  canEdit,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      label: z.string().trim().min(1).max(120).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      isCollapsed: z.boolean().optional(),
      tier: z.number().int().min(1).max(5).optional(),
      type: z.enum(NODE_TYPES).optional(),
      deviceId: z.string().nullable().optional(),
    });
    const input = schema.parse(req.body);

    const existing = await prisma.topologyNode.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, 'Topology node not found', 'NOT_FOUND');

    const node = await prisma.topologyNode.update({ where: { id: existing.id }, data: input });
    res.json(serializeTopologyNode(node));
  })
);

/**
 * PUT /api/topology/layout
 *
 * Saves every node position in one request. Dragging a node fires a PATCH per drop,
 * but the "Save layout" button writes the whole canvas at once.
 */
topologyRouter.put(
  '/layout',
  canEdit,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      nodes: z.array(z.object({ id: z.string(), x: z.number(), y: z.number(), isCollapsed: z.boolean().optional() })),
    });
    const { nodes } = schema.parse(req.body);

    await prisma.$transaction(
      nodes.map(node =>
        prisma.topologyNode.update({
          where: { id: node.id },
          data: { x: node.x, y: node.y, ...(node.isCollapsed === undefined ? {} : { isCollapsed: node.isCollapsed }) },
        })
      )
    );

    const saved = await prisma.topologyNode.findMany({ orderBy: [{ tier: 'asc' }, { x: 'asc' }] });
    res.json({ nodes: saved.map(serializeTopologyNode) });
  })
);

/**
 * POST /api/topology/auto-layout
 *
 * Puts every node into its layer row (ISP / Internet -> Router -> Firewall -> Core -> Distribution ->
 * Access), centred, children under their parent. The "Arrange by layer" button.
 */
topologyRouter.post(
  '/auto-layout',
  canEdit,
  asyncHandler(async (_req, res) => {
    await layoutTiers();
    const nodes = await prisma.topologyNode.findMany({ orderBy: [{ tier: 'asc' }, { x: 'asc' }] });
    res.json({ nodes: nodes.map(serializeTopologyNode) });
  })
);

topologyRouter.delete(
  '/nodes/:id',
  canEdit,
  asyncHandler(async (req, res) => {
    const node = await prisma.topologyNode.findUnique({ where: { id: req.params.id } });
    if (!node) throw new HttpError(404, 'Topology node not found', 'NOT_FOUND');

    // The poller owns the Internet node: removing it means "stop the Internet check",
    // otherwise the next cycle would draw it again
    if (node.id === INTERNET_NODE_ID) {
      await switchInternetCheckOff(authorOf((req as AuthedRequest).user!));
      events.publish({ type: 'settings', at: nowTimestamp() });
      res.json({ success: true });
      return;
    }

    // Dangling links would draw lines to nothing
    await withInternetBandShift(async () => {
      await prisma.topologyLink.deleteMany({ where: { OR: [{ source: node.id }, { target: node.id }] } });
      await prisma.topologyNode.delete({ where: { id: node.id } });
    });
    res.json({ success: true });
  })
);

// ---------------------------------------------------------------- discovery

/**
 * POST /api/topology/discover
 *
 * Follows LLDP/CDP neighbours out from the registered devices (SNMP reads only) and
 * returns the devices that are not registered yet, with the cables they were seen on.
 * Registers nothing: the page lets a person pick which ones to add.
 */
topologyRouter.post(
  '/discover',
  canEdit,
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = z
      .object({
        seedDeviceIds: z.array(z.string()).max(200).optional(),
        maxDepth: z.number().int().min(1).max(5).optional(),
      })
      .parse(req.body ?? {});
    try {
      res.json(await discoverNetwork({ ...input, author: authorOf(req.user!) }));
    } catch (error) {
      if (error instanceof DiscoveryBusyError) throw new HttpError(409, error.message, 'DISCOVERY_RUNNING');
      throw error;
    }
  })
);

// ---------------------------------------------------------------- links

topologyRouter.post(
  '/links',
  canEdit,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      source: z.string().min(1),
      target: z.string().min(1),
      linkType: z.enum(LINK_TYPES),
      sourcePort: portName,
      targetPort: portName,
    });
    const input = schema.parse(req.body);

    if (input.source === input.target) {
      throw new HttpError(400, 'A link needs two different nodes', 'SELF_LINK');
    }

    const nodes = await prisma.topologyNode.findMany({
      where: { id: { in: [input.source, input.target] } },
      select: { id: true },
    });
    if (nodes.length !== 2) throw new HttpError(404, 'One of the nodes does not exist', 'NOT_FOUND');

    // Two nodes may be joined by several cables (a routed uplink plus a VLAN cable, say), but each
    // one needs its own port names: a second cable with no ports could not be told apart from the first
    const existingLinks = await prisma.topologyLink.findMany({
      where: {
        OR: [
          { source: input.source, target: input.target },
          { source: input.target, target: input.source },
        ],
      },
    });
    const endsOf = (link: (typeof existingLinks)[number]) =>
      link.source === input.source
        ? { own: link.sourcePort, far: link.targetPort }
        : { own: link.targetPort, far: link.sourcePort };
    const duplicate = existingLinks.some(link => {
      const ends = endsOf(link);
      if (!input.sourcePort && !input.targetPort) return true;
      return (
        (!!input.sourcePort && ends.own === input.sourcePort) || (!!input.targetPort && ends.far === input.targetPort)
      );
    });
    if (duplicate) throw new HttpError(409, 'These two nodes are already linked', 'LINK_EXISTS');

    const link = await prisma.topologyLink.create({
      data: {
        id: uid('link'),
        source: input.source,
        target: input.target,
        linkType: input.linkType,
        speed: LINK_SPEED_LABEL[input.linkType],
        status: 'up',
        sourcePort: input.sourcePort || null,
        targetPort: input.targetPort || null,
      },
    });
    res.status(201).json(serializeTopologyLink(link));
  })
);

topologyRouter.patch(
  '/links/:id',
  canEdit,
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        linkType: z.enum(LINK_TYPES).optional(),
        sourcePort: portName,
        targetPort: portName,
        route: z.enum(LINK_ROUTES).optional(),
        points: linkPoints,
        // EtherChannel: how many physical cables the link bundles
        members: z.number().int().min(1).max(8).optional(),
      })
      .parse(req.body);
    const existing = await prisma.topologyLink.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, 'Link not found', 'NOT_FOUND');

    const link = await prisma.topologyLink.update({
      where: { id: existing.id },
      data: {
        ...(input.linkType ? { linkType: input.linkType, speed: LINK_SPEED_LABEL[input.linkType] } : {}),
        ...(input.sourcePort !== undefined ? { sourcePort: input.sourcePort || null } : {}),
        ...(input.targetPort !== undefined ? { targetPort: input.targetPort || null } : {}),
        // Once a human edits the ports, the poller stops overwriting them
        ...(input.sourcePort !== undefined || input.targetPort !== undefined ? { discovered: false } : {}),
        ...(input.route ? { route: input.route } : {}),
        ...(input.members !== undefined ? { members: input.members } : {}),
        ...(input.points !== undefined ? { points: input.points.map(({ x, y }) => ({ x: Math.round(x), y: Math.round(y) })) } : {}),
      },
    });
    res.json(serializeTopologyLink(link));
  })
);

topologyRouter.delete(
  '/links/:id',
  canEdit,
  asyncHandler(async (req: AuthedRequest, res) => {
    const existing = await prisma.topologyLink.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, 'Link not found', 'NOT_FOUND');
    await prisma.topologyLink.delete({ where: { id: existing.id } });
    res.json({ success: true });
  })
);
