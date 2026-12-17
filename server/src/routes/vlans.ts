import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import { HttpError, authorOf, requireAuth, requireOperator, type AuthedRequest } from '../middleware/auth.js';
import { serializeVlan, serializeVlanRule } from '../services/serialize.js';
import { writeLog } from '../services/logs.js';
import { VLAN_PURPOSES, applyVlanRules, guessPurpose } from '../services/vlan-placement.js';
import { uid } from '../utils/id.js';
import { nowTimestamp } from '../utils/time.js';

/** Building/floor (a floor plan id), room and purpose; shared by create and edit */
const placementSchema = {
  floorId: z.string().nullable().optional(),
  room: z.string().trim().max(120).optional(),
  purpose: z.enum(VLAN_PURPOSES).optional(),
};

const assertFloor = async (floorId: string | null | undefined): Promise<void> => {
  if (!floorId) return;
  if (!(await prisma.floor.findUnique({ where: { id: floorId }, select: { id: true } }))) {
    throw new HttpError(404, 'Building / floor not found', 'FLOOR_NOT_FOUND');
  }
};

/** The gateway switch's name rides along so the page can say which building's VLAN 305 it is */
const withGateway = { device: { select: { name: true } } } as const;

const findVlan = async (id: string) => {
  const vlan = await prisma.vlan.findUnique({ where: { id }, include: withGateway });
  if (!vlan) throw new HttpError(404, 'VLAN not found', 'NOT_FOUND');
  return vlan;
};

const assertDevice = async (deviceId: string | null | undefined): Promise<void> => {
  if (!deviceId) return;
  if (!(await prisma.device.findUnique({ where: { id: deviceId }, select: { id: true } }))) {
    throw new HttpError(404, 'Gateway switch not found', 'DEVICE_NOT_FOUND');
  }
};

export const vlansRouter = Router();

// VLAN page is hidden from Viewer (CLAUDE.md, section 2.3.6)
vlansRouter.use(requireAuth, requireOperator);

vlansRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const vlans = await prisma.vlan.findMany({ orderBy: { vlanId: 'asc' }, include: withGateway });
    res.json(vlans.map(serializeVlan));
  })
);

// ---------------------------------------------------------------- placement rules

const ruleSchema = z
  .object({
    name: z.string().trim().min(1, 'Rule name is required').max(120),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    vlanFrom: z.number().int().min(1).max(4094).nullable().optional(),
    vlanTo: z.number().int().min(1).max(4094).nullable().optional(),
    subnetPrefix: z.string().trim().max(60).optional(),
    nameContains: z.string().trim().max(60).optional(),
    gatewayDeviceId: z.string().nullable().optional(),
    floorId: z.string().nullable().optional(),
    room: z.string().trim().max(120).optional(),
    purpose: z.enum(['', ...VLAN_PURPOSES]).optional(),
  });

const assertRuleUsable = (rule: {
  vlanFrom?: number | null;
  vlanTo?: number | null;
  subnetPrefix?: string;
  nameContains?: string;
  gatewayDeviceId?: string | null;
}) => {
  if (rule.vlanFrom != null && rule.vlanTo != null && rule.vlanFrom > rule.vlanTo) {
    throw new HttpError(400, 'The VLAN range starts after it ends', 'BAD_RANGE');
  }
  const hasCondition =
    rule.vlanFrom != null ||
    rule.vlanTo != null ||
    Boolean(rule.subnetPrefix?.trim()) ||
    Boolean(rule.nameContains?.trim()) ||
    Boolean(rule.gatewayDeviceId);
  if (!hasCondition) {
    throw new HttpError(
      400,
      'A rule needs at least one condition: a VLAN range, a subnet prefix, a name or a gateway switch',
      'NO_CONDITION'
    );
  }
};

vlansRouter.get(
  '/rules',
  asyncHandler(async (_req, res) => {
    const rules = await prisma.vlanRule.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
    res.json(rules.map(serializeVlanRule));
  })
);

vlansRouter.post(
  '/rules',
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = ruleSchema.parse(req.body);
    assertRuleUsable(input);
    await assertFloor(input.floorId);
    await assertDevice(input.gatewayDeviceId);
    const now = nowTimestamp();
    const rule = await prisma.vlanRule.create({
      data: {
        id: uid('vrule'),
        name: input.name,
        sortOrder: input.sortOrder ?? 0,
        vlanFrom: input.vlanFrom ?? null,
        vlanTo: input.vlanTo ?? null,
        subnetPrefix: input.subnetPrefix ?? '',
        nameContains: input.nameContains ?? '',
        gatewayDeviceId: input.gatewayDeviceId ?? null,
        floorId: input.floorId ?? null,
        room: input.room ?? '',
        purpose: input.purpose ?? '',
        createdAt: now,
        updatedAt: now,
      },
    });
    const placed = await applyVlanRules();
    await writeLog({
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%VLAN-6-RULE_SAVED',
      message: `${authorOf(req.user!)} added VLAN placement rule "${rule.name}"`,
    });
    res.status(201).json({ rule: serializeVlanRule(rule), placed });
  })
);

vlansRouter.patch(
  '/rules/:ruleId',
  asyncHandler(async (req: AuthedRequest, res) => {
    const input = ruleSchema.partial().parse(req.body);
    const existing = await prisma.vlanRule.findUnique({ where: { id: req.params.ruleId } });
    if (!existing) throw new HttpError(404, 'Rule not found', 'NOT_FOUND');
    const merged = { ...existing, ...input };
    assertRuleUsable(merged);
    await assertFloor(input.floorId);
    await assertDevice(input.gatewayDeviceId);
    const rule = await prisma.vlanRule.update({
      where: { id: existing.id },
      data: { ...input, updatedAt: nowTimestamp() },
    });
    const placed = await applyVlanRules();
    await writeLog({
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%VLAN-6-RULE_SAVED',
      message: `${authorOf(req.user!)} edited VLAN placement rule "${rule.name}"`,
    });
    res.json({ rule: serializeVlanRule(rule), placed });
  })
);

vlansRouter.delete(
  '/rules/:ruleId',
  asyncHandler(async (req: AuthedRequest, res) => {
    const existing = await prisma.vlanRule.findUnique({ where: { id: req.params.ruleId } });
    if (!existing) throw new HttpError(404, 'Rule not found', 'NOT_FOUND');
    await prisma.vlanRule.delete({ where: { id: existing.id } });
    // VLANs it had placed fall back to the next matching rule, or to unplaced
    await applyVlanRules();
    await writeLog({
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%VLAN-5-RULE_DELETED',
      message: `${authorOf(req.user!)} deleted VLAN placement rule "${existing.name}"`,
    });
    res.json({ success: true });
  })
);

/** POST /api/vlans/rules/apply: run every rule again over the VLANs not placed by hand */
vlansRouter.post(
  '/rules/apply',
  asyncHandler(async (_req, res) => {
    const placed = await applyVlanRules();
    res.json({ placed });
  })
);

/**
 * POST /api/vlans
 *
 * Records a VLAN in NetMonitor's documentation. It does not create the VLAN on any
 * switch — NetMonitor is read-only towards the network apart from port admin state.
 * VLANs the collector finds over SNMP are added automatically with `discovered: true`.
 */
vlansRouter.post(
  '/',
  asyncHandler(async (req: AuthedRequest, res) => {
    const schema = z.object({
      vlanId: z.number().int().min(1).max(4094).optional(),
      // older clients and test scripts send the VLAN number as `id`
      id: z.number().int().min(1).max(4094).optional(),
      // the gateway switch; none = not tied to one building's switch
      deviceId: z.string().nullable().optional(),
      name: z.string().trim().min(1).max(120),
      subnet: z.string().trim().max(60).optional(),
      gateway: z.string().trim().max(60).optional(),
      dhcpTotal: z.number().int().min(0).max(1_000_000).optional(),
      dhcpUsed: z.number().int().min(0).max(1_000_000).optional(),
      description: z.string().trim().max(400).optional(),
      status: z.enum(['active', 'degraded']).optional(),
      ...placementSchema,
    });
    const { id: legacyId, vlanId: givenId, deviceId: givenDevice, ...input } = schema.parse(req.body);
    const vlanId = givenId ?? legacyId;
    if (vlanId === undefined) throw new HttpError(400, 'VLAN number is required', 'BAD_ID');
    const deviceId = givenDevice ?? null;
    await assertFloor(input.floorId);
    await assertDevice(deviceId);
    // Any placement given here is a person's decision; none means "let the rules decide"
    const manual = input.floorId !== undefined || input.room !== undefined || input.purpose !== undefined;

    // One row per VLAN number per gateway switch (isSet:false: a missing field is not `null` on MongoDB)
    const duplicate = await prisma.vlan.findFirst({
      where: deviceId
        ? { vlanId, deviceId }
        : { vlanId, OR: [{ deviceId: null }, { deviceId: { isSet: false } }] },
    });
    if (duplicate) {
      throw new HttpError(409, `VLAN ${vlanId} already exists on that switch`, 'VLAN_EXISTS');
    }

    const vlan = await prisma.vlan.create({
      data: {
        id: uid('vlan'),
        vlanId,
        deviceId,
        name: input.name,
        subnet: input.subnet ?? '',
        gateway: input.gateway ?? '',
        dhcpTotal: input.dhcpTotal ?? 0,
        dhcpUsed: input.dhcpUsed ?? 0,
        description: input.description ?? '',
        status: input.status ?? 'active',
        discovered: false,
        floorId: input.floorId ?? null,
        room: input.room ?? '',
        purpose: input.purpose ?? guessPurpose(vlanId, input.name),
        assignedBy: manual ? 'manual' : 'auto',
      },
    });
    if (!manual) await applyVlanRules();

    await writeLog({
      severity: 'Info',
      host: 'NetMonitor-Core',
      ip: input.gateway ?? '',
      tag: '%VLAN-6-DOCUMENTED',
      message: `VLAN ${vlan.vlanId} (${vlan.name}) documented by ${authorOf(req.user!)}`,
    });

    res.status(201).json(serializeVlan(await findVlan(vlan.id)));
  })
);

vlansRouter.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    const schema = z.object({
      name: z.string().trim().min(1).max(120).optional(),
      subnet: z.string().trim().max(60).optional(),
      gateway: z.string().trim().max(60).optional(),
      dhcpTotal: z.number().int().min(0).max(1_000_000).optional(),
      dhcpUsed: z.number().int().min(0).max(1_000_000).optional(),
      description: z.string().trim().max(400).optional(),
      status: z.enum(['active', 'degraded']).optional(),
      ...placementSchema,
      // true = forget the hand placement and let the rules place it again
      useRules: z.boolean().optional(),
    });
    const { useRules, ...input } = schema.parse(req.body);
    await assertFloor(input.floorId);
    const { id } = await findVlan(req.params.id);

    const placedByHand = input.floorId !== undefined || input.room !== undefined || input.purpose !== undefined;
    await prisma.vlan.update({
      where: { id },
      data: {
        ...input,
        ...(useRules ? { assignedBy: 'auto', ruleId: null } : placedByHand ? { assignedBy: 'manual', ruleId: null } : {}),
      },
    });
    if (useRules) await applyVlanRules();
    res.json(serializeVlan(await findVlan(id)));
  })
);

vlansRouter.delete(
  '/:id',
  asyncHandler(async (req: AuthedRequest, res) => {
    const vlan = await findVlan(req.params.id);
    const id = vlan.vlanId;

    // A discovered VLAN comes straight back on the next poll, so say so rather than
    // letting it look like the delete silently failed.
    if (vlan.discovered) {
      throw new HttpError(
        400,
        `VLAN ${id} was discovered on a monitored device. Remove it from the switch, or it will reappear on the next poll.`,
        'VLAN_DISCOVERED'
      );
    }

    await prisma.vlan.delete({ where: { id: vlan.id } });
    await writeLog({
      severity: 'Notice',
      host: 'NetMonitor-Core',
      ip: '',
      tag: '%VLAN-5-REMOVED',
      message: `VLAN ${id} (${vlan.name}) removed from documentation by ${authorOf(req.user!)}`,
    });
    res.json({ success: true });
  })
);
