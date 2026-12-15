import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import {
  HttpError,
  authorOf,
  requireAdmin,
  requireAuth,
  requireOperator,
  type AuthedRequest,
} from '../middleware/auth.js';
import { serializeAccessPoint, serializeAccessPointForRole, serializeClient, serializeFloor } from '../services/serialize.js';
import { uid } from '../utils/id.js';
import { nowTimestamp } from '../utils/time.js';
import { writeLog } from '../services/logs.js';
import { events } from '../services/events.js';
import { getSettings } from '../services/settings.js';
import { applyProbe, probeAccessPoint } from '../services/ap-poller.js';
import { env } from '../env.js';
import { IPV4 } from './devices.js';

export const wirelessRouter = Router();
wirelessRouter.use(requireAuth);

/**
 * Wi-Fi: access points placed on floor plans, with Up/Down from an ICMP ping
 * (ทก. 2.3.5.1.2, 2.3.11.1.5).
 *
 * The faculty's APs are managed by RUCKUS One; channel, client and RSSI data still
 * live there and the page links out to it. What we own here is "where is each AP and
 * is it answering", which needs nothing more than the AP's IP.
 *
 * Reading is open to every role (an AP's Up/Down is device status, which Viewers may
 * see); changing the plan needs Admin/Engineer, deleting needs Admin.
 */

/** A data: URL of a PNG/JPEG/WebP/SVG floor plan, capped so one upload cannot bloat the DB. */
const imageDataSchema = z
  .string()
  .max(6_000_000, 'Floor plan image is too large (limit about 4 MB)')
  .regex(/^data:image\/(png|jpeg|webp|svg\+xml);base64,/, 'Upload a PNG, JPEG, WebP or SVG image');

const timeoutMs = async (): Promise<number> => {
  const settings = await getSettings();
  return settings.pingTimeoutMs > 0 ? settings.pingTimeoutMs : env.snmp.timeoutMs;
};

const publish = (): void => events.publish({ type: 'wireless', at: nowTimestamp() });

// ---------------------------------------------------------------- floors

wirelessRouter.get(
  '/floors',
  asyncHandler(async (_req, res) => {
    const floors = await prisma.floor.findMany({ orderBy: [{ building: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }] });
    res.json(floors.map(serializeFloor));
  })
);

/** The plan image on its own: it is large, so lists never carry it. */
wirelessRouter.get(
  '/floors/:id/image',
  asyncHandler(async (req, res) => {
    const floor = await prisma.floor.findUnique({ where: { id: req.params.id }, select: { imageData: true } });
    if (!floor) throw new HttpError(404, 'Floor not found', 'NOT_FOUND');
    res.json({ imageData: floor.imageData ?? null });
  })
);

const floorSchema = z.object({
  building: z.string().trim().min(1, 'Building is required').max(120),
  name: z.string().trim().min(1, 'Floor name is required').max(120),
  sortOrder: z.number().int().min(-100).max(1000).optional(),
  imageData: imageDataSchema.nullable().optional(),
});

wirelessRouter.post(
  '/floors',
  requireOperator,
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = floorSchema.parse(req.body);
    const now = nowTimestamp();
    const floor = await prisma.floor.create({
      data: { id: uid('floor'), ...input, imageData: input.imageData ?? null, createdAt: now, updatedAt: now },
    });
    await writeLog({
      facility: 'WIRELESS',
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%NETMON-6-FLOOR_ADDED',
      message: `${authorOf(req.user!)} added floor plan "${floor.building} / ${floor.name}"`,
    });
    publish();
    res.status(201).json(serializeFloor(floor));
  })
);

wirelessRouter.patch(
  '/floors/:id',
  requireOperator,
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = floorSchema.partial().parse(req.body);
    const existing = await prisma.floor.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, 'Floor not found', 'NOT_FOUND');

    const floor = await prisma.floor.update({
      where: { id: existing.id },
      data: { ...input, updatedAt: nowTimestamp() },
    });
    // The AP list shows building/floor as text; keep it in step with the plan it sits on
    if (input.building || input.name) {
      await prisma.accessPoint.updateMany({
        where: { floorId: floor.id },
        data: { building: floor.building, floor: floor.name },
      });
    }
    if (input.imageData !== undefined) {
      await writeLog({
        facility: 'WIRELESS',
        severity: 'Info',
        host: 'NetMonitor-Core',
        ip: '',
        tag: '%NETMON-6-FLOOR_PLAN',
        message: `${authorOf(req.user!)} ${input.imageData ? 'uploaded a new' : 'removed the'} plan image for "${floor.building} / ${floor.name}"`,
      });
    }
    publish();
    res.json(serializeFloor(floor));
  })
);

wirelessRouter.delete(
  '/floors/:id',
  requireAdmin,
  asyncHandler(async (req: AuthedRequest, res) => {
    const floor = await prisma.floor.findUnique({ where: { id: req.params.id } });
    if (!floor) throw new HttpError(404, 'Floor not found', 'NOT_FOUND');
    // APs survive; they just lose their position (onDelete: SetNull)
    await prisma.accessPoint.updateMany({ where: { floorId: floor.id }, data: { x: null, y: null } });
    await prisma.floor.delete({ where: { id: floor.id } });
    await writeLog({
      facility: 'WIRELESS',
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%NETMON-5-FLOOR_DELETED',
      message: `${authorOf(req.user!)} deleted floor plan "${floor.building} / ${floor.name}"`,
    });
    publish();
    res.json({ success: true });
  })
);

// ---------------------------------------------------------------- access points

wirelessRouter.get(
  '/access-points',
  asyncHandler(async (req: AuthedRequest, res) => {
    const aps = await prisma.accessPoint.findMany({ orderBy: { name: 'asc' } });
    res.json(aps.map(ap => serializeAccessPointForRole(ap, req.user!.role)));
  })
);

wirelessRouter.get(
  '/clients',
  asyncHandler(async (_req, res) => {
    const clients = await prisma.clientSession.findMany({ orderBy: { hostname: 'asc' } });
    res.json(clients.map(serializeClient));
  })
);

const apSchema = z.object({
  name: z.string().trim().min(1, 'AP name is required').max(120),
  ip: z.string().trim().regex(IPV4, 'Enter a valid IPv4 address'),
  mac: z.string().trim().max(32).optional(),
  model: z.string().trim().max(160).optional(),
  location: z.string().trim().max(200).optional(),
  assetNumber: z.string().trim().max(60).optional(),
  floorId: z.string().nullable().optional(),
  x: z.number().min(0).max(1).nullable().optional(),
  y: z.number().min(0).max(1).nullable().optional(),
  pollEnabled: z.boolean().optional(),
});

/** Copy building/floor text from the plan the AP is placed on. */
const floorLabels = async (floorId: string | null | undefined) => {
  if (floorId === undefined) return {};
  if (floorId === null) return { floorId: null, x: null, y: null };
  const floor = await prisma.floor.findUnique({ where: { id: floorId } });
  if (!floor) throw new HttpError(404, 'Floor not found', 'NOT_FOUND');
  return { floorId: floor.id, building: floor.building, floor: floor.name };
};

/**
 * POST /api/wireless/access-points/test-ping
 * Ping an address before saving, so a typo in the IP shows up in the dialog.
 */
wirelessRouter.post(
  '/access-points/test-ping',
  requireOperator,
  asyncHandler(async (req, res) => {
    const { ip } = apSchema.pick({ ip: true }).parse(req.body);
    res.json(await probeAccessPoint(ip, await timeoutMs()));
  })
);

wirelessRouter.post(
  '/access-points',
  requireOperator,
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = apSchema.parse(req.body);
    if (await prisma.accessPoint.findFirst({ where: { OR: [{ name: input.name }, { ip: input.ip }] } })) {
      throw new HttpError(409, 'An access point with this name or IP already exists', 'AP_EXISTS');
    }

    const { floorId, ...rest } = input;
    const ap = await prisma.accessPoint.create({
      data: { id: uid('ap'), ...rest, ...(await floorLabels(floorId)) },
    });
    await writeLog({
      facility: 'WIRELESS',
      severity: 'Info',
      host: ap.name,
      ip: ap.ip,
      tag: '%NETMON-6-AP_ADDED',
      message: `${authorOf(req.user!)} added access point ${ap.name}`,
    });

    // Probe right away so the dot is not grey until the next 5-minute cycle.
    // A first probe never alerts: a new AP starts offline, and only up -> down alerts.
    const fresh = await applyProbe(ap, await probeAccessPoint(ap.ip, await timeoutMs()));
    publish();
    res.status(201).json(serializeAccessPoint(fresh));
  })
);

wirelessRouter.patch(
  '/access-points/:id',
  requireOperator,
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = apSchema.partial().parse(req.body);
    const existing = await prisma.accessPoint.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, 'Access point not found', 'NOT_FOUND');

    if (input.name && input.name !== existing.name && (await prisma.accessPoint.findFirst({ where: { name: input.name } }))) {
      throw new HttpError(409, 'An access point with this name already exists', 'NAME_TAKEN');
    }
    if (input.ip && input.ip !== existing.ip && (await prisma.accessPoint.findFirst({ where: { ip: input.ip } }))) {
      throw new HttpError(409, 'An access point with this IP already exists', 'IP_TAKEN');
    }

    const { floorId, ...rest } = input;
    const ap = await prisma.accessPoint.update({
      where: { id: existing.id },
      data: { ...rest, ...(await floorLabels(floorId)) },
    });

    // Moving a dot on the plan is routine; changing where we poll it is worth a log line
    const reconfigured = input.ip !== undefined || input.name !== undefined;
    if (reconfigured) {
      await writeLog({
        facility: 'WIRELESS',
        severity: 'Notice',
        host: ap.name,
        ip: ap.ip,
        tag: '%NETMON-5-AP_RECONFIGURED',
        message: `${authorOf(req.user!)} changed access point ${ap.name}`,
      });
    }
    publish();
    res.json(serializeAccessPoint(ap));
  })
);

/** Probe one AP now and store the result, for the "check now" button. */
wirelessRouter.post(
  '/access-points/:id/probe',
  requireOperator,
  asyncHandler(async (req, res) => {
    const ap = await prisma.accessPoint.findUnique({ where: { id: req.params.id } });
    if (!ap) throw new HttpError(404, 'Access point not found', 'NOT_FOUND');
    const probe = await probeAccessPoint(ap.ip, await timeoutMs());
    const updated = await applyProbe(ap, probe);
    publish();
    res.json({ probe, accessPoint: serializeAccessPoint(updated) });
  })
);

wirelessRouter.delete(
  '/access-points/:id',
  requireAdmin,
  asyncHandler(async (req: AuthedRequest, res) => {
    const ap = await prisma.accessPoint.findUnique({ where: { id: req.params.id } });
    if (!ap) throw new HttpError(404, 'Access point not found', 'NOT_FOUND');
    await prisma.accessPoint.delete({ where: { id: ap.id } });
    await writeLog({
      facility: 'WIRELESS',
      severity: 'Notice',
      host: ap.name,
      ip: ap.ip,
      tag: '%NETMON-5-AP_DELETED',
      message: `${authorOf(req.user!)} deleted access point ${ap.name}`,
    });
    publish();
    res.json({ success: true });
  })
);
