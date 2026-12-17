import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import { HttpError, authorOf, requireAuth, requireOperator, type AuthedRequest } from '../middleware/auth.js';
import { serializePort } from '../services/serialize.js';
import { writeLog } from '../services/logs.js';
import { getSettings } from '../services/settings.js';
import { runPollCycle } from '../services/poller.js';
import { targetFromDevice } from '../snmp/target.js';
import { withSnmp } from '../snmp/client.js';
import { CISCO, IF_ADMIN_STATUS, IF_MIB, Q_BRIDGE } from '../snmp/oids.js';
import { env } from '../env.js';
import { nowTimestamp } from '../utils/time.js';
import type { Device } from '@prisma/client';

export const portsRouter = Router();

// The Ports page is hidden from Viewer (CLAUDE.md, section 2.3.6)
portsRouter.use(requireAuth, requireOperator);

/**
 * GET /api/ports
 *
 * Returns `{ [deviceId]: PortInfo[] }` — the exact shape of the frontend's
 * `portsByDevice` map, so the Ports page needs no reshaping.
 */
portsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const ports = await prisma.port.findMany({ orderBy: [{ deviceId: 'asc' }, { portId: 'asc' }] });
    const grouped: Record<string, ReturnType<typeof serializePort>[]> = {};
    for (const port of ports) {
      (grouped[port.deviceId] ??= []).push(serializePort(port));
    }
    res.json(grouped);
  })
);

portsRouter.get(
  '/:deviceId',
  asyncHandler(async (req, res) => {
    const ports = await prisma.port.findMany({
      where: { deviceId: req.params.deviceId },
      orderBy: { portId: 'asc' },
    });
    res.json(ports.map(serializePort));
  })
);

/** Look up a device and one of its ports by the 1-based number the Ports page shows. */
const findPort = async (deviceId: string, rawPortId: string) => {
  const portId = Number(rawPortId);
  if (!Number.isInteger(portId)) throw new HttpError(400, 'Port id must be a number', 'BAD_PORT');
  const device = await prisma.device.findUnique({ where: { id: deviceId } });
  if (!device) throw new HttpError(404, 'Device not found', 'NOT_FOUND');
  const port = await prisma.port.findFirst({ where: { deviceId: device.id, portId } });
  if (!port) throw new HttpError(404, 'Port not found on this device', 'NOT_FOUND');
  return { device, port };
};

/** The SNMP target used for SETs: the RW community on v2c, the same user on v3. */
const writeTarget = async (device: Device) => {
  if (device.snmpVersion === '2c' && !device.snmpWriteCommunity) {
    throw new HttpError(
      400,
      'This device has no SNMP write community configured, so its ports cannot be changed from NetMonitor. ' +
        'Add one in the device settings, or make the change on the switch itself.',
      'NO_WRITE_CREDENTIAL'
    );
  }
  const settings = await getSettings();
  return targetFromDevice(device, {
    snmpCommunity: device.snmpWriteCommunity ?? device.snmpCommunity,
    timeoutMs: settings.pingTimeoutMs > 0 ? settings.pingTimeoutMs : env.snmp.timeoutMs,
  });
};

/**
 * POST /api/ports/:deviceId/:portId/vlan
 *
 * Moves an access port to another VLAN (ทก. 2.3.8.4), over SNMP SET:
 *   Cisco  -> CISCO-VLAN-MEMBERSHIP-MIB vmVlan.<ifIndex>   (Integer)
 *   others -> Q-BRIDGE-MIB dot1qPvid.<ifIndex>             (Unsigned32)
 *
 * Only the access/native VLAN changes. Trunk allowed-lists are left alone on purpose:
 * rewriting a trunk from a web form is how a whole floor goes dark.
 * On Q-BRIDGE agents that also need egress membership set, the switch refuses the SET
 * and the reason is reported back rather than half-applied.
 */
portsRouter.post(
  '/:deviceId/:portId/vlan',
  asyncHandler(async (req: AuthedRequest, res) => {
    const { vlan } = z.object({ vlan: z.number().int().min(1).max(4094) }).parse(req.body);
    const { device, port } = await findPort(req.params.deviceId, req.params.portId);

    const known = await prisma.vlan.findFirst({ where: { vlanId: vlan } });
    if (!known) {
      throw new HttpError(
        400,
        `VLAN ${vlan} does not exist yet. Create it on the VLAN page (and on the switch) first.`,
        'UNKNOWN_VLAN'
      );
    }
    if (port.vlan === vlan) {
      res.json(serializePort(port));
      return;
    }

    const target = await writeTarget(device);
    // vendor holds the label the collector stored, e.g. "Cisco Systems"
    const isCisco = /cisco/i.test(device.vendor);
    try {
      await withSnmp(target, session =>
        isCisco
          ? session.setInt(`${CISCO.vmVlan}.${port.ifIndex}`, vlan)
          : session.setGauge(`${Q_BRIDGE.dot1qPvid}.${port.ifIndex}`, vlan)
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'SNMP SET failed';
      await writeLog({
        severity: 'Error',
        host: device.name,
        ip: device.ip,
        tag: '%NETMON-3-VLAN_SET_FAILED',
        message: `${authorOf(req.user!)} tried to move ${port.name} to VLAN ${vlan} but the device refused: ${message}`,
      });
      throw new HttpError(502, `The device refused the change: ${message}`, 'SNMP_SET_FAILED');
    }

    const updated = await prisma.port.update({
      where: { id: port.id },
      data: { vlan, vlanName: known.name },
    });
    await writeLog({
      facility: 'LINK',
      severity: 'Notice',
      host: device.name,
      ip: device.ip,
      tag: '%NETMON-5-PORT_VLAN',
      message: `${authorOf(req.user!)} moved ${port.name} from VLAN ${port.vlan} to VLAN ${vlan} (${known.name})`,
    });
    void runPollCycle([device.id]).catch(() => undefined);
    res.json(serializePort(updated));
  })
);

/**
 * PATCH /api/ports/:deviceId/:portId/monitored
 *
 * Mark a port as a connection port, so it raises Down / Recovery alerts even without an
 * LLDP neighbour or a Topology link (e.g. the uplink to a server or a non-LLDP switch).
 */
portsRouter.patch(
  '/:deviceId/:portId/monitored',
  asyncHandler(async (req: AuthedRequest, res) => {
    const { monitored } = z.object({ monitored: z.boolean() }).parse(req.body);
    const { device, port } = await findPort(req.params.deviceId, req.params.portId);
    const updated = await prisma.port.update({ where: { id: port.id }, data: { monitored } });
    await writeLog({
      facility: 'LINK',
      severity: 'Info',
      host: device.name,
      ip: device.ip,
      tag: '%NETMON-6-PORT_MONITOR',
      message: `${authorOf(req.user!)} ${monitored ? 'started' : 'stopped'} alerting on link changes of ${port.name}`,
    });
    res.json(serializePort(updated));
  })
);

/**
 * PATCH /api/ports/:deviceId/:portId/manual-fault
 *
 * Mark a port as broken by hand (ทก. 2.10.1.5). SNMP only sees CRC errors and
 * err-disabled; a jack with a broken latch or dead pins just reads "down", the same as
 * an unplugged one. The mark is kept until a person clears it; polls never touch it.
 */
portsRouter.patch(
  '/:deviceId/:portId/manual-fault',
  asyncHandler(async (req: AuthedRequest, res) => {
    const { manualFault, note } = z
      .object({
        manualFault: z.boolean(),
        note: z.string().trim().max(200, 'Note must be 200 characters or fewer').optional(),
      })
      .parse(req.body);
    const { device, port } = await findPort(req.params.deviceId, req.params.portId);
    const author = authorOf(req.user!);
    const updated = await prisma.port.update({
      where: { id: port.id },
      data: manualFault
        ? { manualFault: true, manualFaultNote: note || null, manualFaultBy: author, manualFaultAt: nowTimestamp() }
        : { manualFault: false, manualFaultNote: null, manualFaultBy: null, manualFaultAt: null },
    });
    await writeLog({
      facility: 'LINK',
      severity: manualFault ? 'Warning' : 'Info',
      host: device.name,
      ip: device.ip,
      tag: manualFault ? '%NETMON-4-PORT_MARKED_FAULTY' : '%NETMON-6-PORT_FAULT_CLEARED',
      message: manualFault
        ? `${author} marked ${port.name} as broken${note ? `: ${note}` : ''}`
        : `${author} cleared the broken mark on ${port.name}`,
    });
    res.json(serializePort(updated));
  })
);

/**
 * POST /api/ports/:deviceId/:portId/admin
 *
 * Really shuts or un-shuts the port, by writing ifAdminStatus over SNMP.
 *
 * This needs a read-write credential: set `snmpWriteCommunity` on the device (v2c)
 * or give the v3 user write access. Without one the switch answers with a
 * no-access error and nothing changes, which is reported back as a 502.
 */
portsRouter.post(
  '/:deviceId/:portId/admin',
  asyncHandler(async (req: AuthedRequest, res) => {
    const { adminUp } = z.object({ adminUp: z.boolean() }).parse(req.body);
    const { device, port } = await findPort(req.params.deviceId, req.params.portId);
    const target = await writeTarget(device);

    try {
      await withSnmp(target, session =>
        session.setInt(
          `${IF_MIB.ifAdminStatus}.${port.ifIndex}`,
          adminUp ? IF_ADMIN_STATUS.up : IF_ADMIN_STATUS.down
        )
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : 'SNMP SET failed';
      await writeLog({
        severity: 'Error',
        host: device.name,
        ip: device.ip,
        tag: '%NETMON-3-PORT_SET_FAILED',
        message: `${authorOf(req.user!)} tried to set ${port.name} ${adminUp ? 'up' : 'down'} but the device refused: ${message}`,
      });
      throw new HttpError(502, `The device refused the change: ${message}`, 'SNMP_SET_FAILED');
    }

    // Reflect the change immediately; the next poll confirms it from the device itself
    const updated = await prisma.port.update({
      where: { id: port.id },
      data: {
        adminUp,
        status: adminUp ? 'up' : 'down',
        // shutdown / no shutdown clears an err-disable, but a bad cable keeps failing CRC
        fault: adminUp && port.fault === 'crc' ? 'crc' : null,
        ...(adminUp && port.fault === 'crc' ? { status: 'error' } : {}),
      },
    });

    await writeLog({
      facility: 'LINK',
      severity: 'Notice',
      host: device.name,
      ip: device.ip,
      tag: '%NETMON-5-PORT_ADMIN',
      message: `${authorOf(req.user!)} set ${port.name} administratively ${adminUp ? 'up (no shutdown)' : 'down (shutdown)'}`,
    });

    // Re-poll in the background so counters and oper status catch up
    void runPollCycle([device.id]).catch(() => undefined);

    res.json(serializePort(updated));
  })
);
