import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import { HttpError, authorOf, requireAuth, requireOperator, type AuthedRequest } from '../middleware/auth.js';
import { sha256, uid } from '../utils/id.js';
import { nowTimestamp } from '../utils/time.js';
import { serializeBackup } from '../services/serialize.js';
import { writeLog } from '../services/logs.js';
import { SshPullError, pullRunningConfig } from '../services/ssh-config.js';
import { sshPullSupported } from '../utils/ssh-support.js';

export const backupsRouter = Router();

// Backup Manager is hidden from Viewer (CLAUDE.md, section 2.3.6)
backupsRouter.use(requireAuth, requireOperator);

const formatFor = (deviceType: string, vendor: string, content: string): string => {
  if (content.trimStart().startsWith('{')) return 'json';
  if (deviceType === 'Firewall' || /fortinet/i.test(vendor)) return 'fortios';
  if (/cisco/i.test(vendor)) return 'cisco_ios';
  return 'generic';
};

backupsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    const backups = await prisma.backup.findMany({
      where: deviceId ? { deviceId } : undefined,
      orderBy: { timestamp: 'desc' },
    });
    res.json(backups.map(serializeBackup));
  })
);

/**
 * POST /api/backups
 *
 * Archives a device configuration with a real SHA-256 checksum.
 *
 * Supply the text as `configContent` (paste or file upload in the Backup Manager) and
 * it is archived and kept as the device's current config; POST /api/backups/pull
 * reads it from the device over SSH instead. With no text
 * and nothing stored yet, the request is rejected rather than archiving an empty file.
 */
backupsRouter.post(
  '/',
  asyncHandler(async (req: AuthedRequest, res) => {
    const schema = z.object({
      deviceId: z.string().min(1),
      versionTag: z.string().trim().min(1).max(120),
      triggerType: z.enum(['manual', 'scheduled', 'pre-change']).default('manual'),
      notes: z.string().trim().max(1000).optional(),
      configContent: z.string().max(2_000_000).optional(),
    });
    const input = schema.parse(req.body);

    const device = await prisma.device.findUnique({ where: { id: input.deviceId } });
    if (!device) throw new HttpError(404, 'Device not found', 'NOT_FOUND');

    const content = (input.configContent ?? device.config ?? '').trim();
    if (!content) {
      throw new HttpError(
        400,
        `No configuration stored for ${device.name}. Paste or upload its running-config to archive a snapshot.`,
        'NO_CONFIG'
      );
    }

    const author = authorOf(req.user!);
    const timestamp = nowTimestamp();

    const backup = await prisma.backup.create({
      data: {
        id: uid('bk'),
        deviceId: device.id,
        deviceName: device.name,
        deviceIp: device.ip,
        deviceType: device.type,
        versionTag: input.versionTag,
        timestamp,
        sizeKb: Math.max(0.1, Math.round((content.length / 1024) * 10) / 10),
        checksumSha256: sha256(content),
        triggeredBy: author,
        triggerType: input.triggerType,
        configContent: content,
        format: formatFor(device.type, device.vendor, content),
        notes: input.notes || `Snapshot archived by ${author}`,
      },
    });

    // A freshly supplied config becomes the device's current one
    if (input.configContent && content !== (device.config ?? '').trim()) {
      await prisma.device.update({ where: { id: device.id }, data: { config: content, updatedAt: timestamp } });
    }

    await writeLog({
      severity: 'Info',
      host: device.name,
      ip: device.ip,
      tag: '%CFG-6-BACKUP_ARCHIVED',
      message: `Configuration backup [${input.versionTag}] created by ${author} (SHA-256: ${backup.checksumSha256.slice(0, 12)}...)`,
    });

    res.status(201).json(serializeBackup(backup));
  })
);

/**
 * POST /api/backups/pull
 *
 * Logs into the device over SSH, reads `show running-config` and archives it
 * (ทก. 2.3.8.2). Read-only: no configuration command is ever sent. The device needs
 * an SSH username and password in its settings.
 */
backupsRouter.post(
  '/pull',
  asyncHandler(async (req: AuthedRequest, res) => {
    const schema = z.object({
      deviceId: z.string().min(1),
      versionTag: z.string().trim().max(120).optional(),
      notes: z.string().trim().max(1000).optional(),
    });
    const input = schema.parse(req.body);

    const device = await prisma.device.findUnique({ where: { id: input.deviceId } });
    if (!device) throw new HttpError(404, 'Device not found', 'NOT_FOUND');
    if (!sshPullSupported(device)) {
      throw new HttpError(
        400,
        `${device.name} is not a Cisco IOS device (${device.type}, ${device.vendor}); the SSH pull only reads "show running-config"`,
        'SSH_UNSUPPORTED'
      );
    }
    if (!device.sshUsername || !device.sshPassword) {
      throw new HttpError(
        400,
        `${device.name} has no SSH login yet. Set the SSH username and password in the device settings first.`,
        'NO_SSH_CREDENTIALS'
      );
    }
    if (inFlight.has(device.id)) {
      throw new HttpError(409, `A config pull from ${device.name} is already running`, 'PULL_IN_PROGRESS');
    }

    const author = authorOf(req.user!);
    inFlight.add(device.id);
    let pulled;
    try {
      pulled = await pullRunningConfig({
        host: device.ip,
        port: device.sshPort,
        username: device.sshUsername,
        password: device.sshPassword,
        enableSecret: device.sshEnableSecret,
        expectedHostKey: device.sshHostKey,
      });
    } catch (err) {
      const reason = err instanceof SshPullError ? err.message : (err as Error).message;
      await writeLog({
        severity: 'Warning',
        host: device.name,
        ip: device.ip,
        tag: '%CFG-4-SSH_PULL_FAILED',
        message: `Config pull over SSH requested by ${author} failed: ${reason}`,
      });
      throw new HttpError(502, reason, err instanceof SshPullError ? err.code : 'SSH_ERROR');
    } finally {
      inFlight.delete(device.id);
    }

    const content = pulled.config;
    const timestamp = nowTimestamp();
    const checksum = sha256(content);
    const previous = await prisma.backup.findFirst({
      where: { deviceId: device.id },
      orderBy: { timestamp: 'desc' },
      select: { checksumSha256: true },
    });
    const unchanged = previous?.checksumSha256 === checksum;

    const backup = await prisma.backup.create({
      data: {
        id: uid('bk'),
        deviceId: device.id,
        deviceName: device.name,
        deviceIp: device.ip,
        deviceType: device.type,
        versionTag: input.versionTag || `SSH ${timestamp}`,
        timestamp,
        sizeKb: Math.max(0.1, Math.round((content.length / 1024) * 10) / 10),
        checksumSha256: checksum,
        triggeredBy: author,
        triggerType: 'manual',
        configContent: content,
        format: formatFor(device.type, device.vendor, content),
        notes:
          input.notes ||
          `Pulled over SSH (show running-config) by ${author}` + (unchanged ? ' · identical to the previous backup' : ''),
      },
    });

    await prisma.device.update({
      where: { id: device.id },
      data: {
        config: content,
        lastSshPullAt: timestamp,
        // Trust on first use: remember the key so a different one is refused next time
        ...(device.sshHostKey ? {} : { sshHostKey: pulled.hostKey }),
        updatedAt: timestamp,
      },
    });

    await writeLog({
      severity: 'Info',
      host: device.name,
      ip: device.ip,
      tag: '%CFG-6-SSH_PULLED',
      message:
        `Running-config pulled over SSH by ${author} [${backup.versionTag}] ` +
        `(SHA-256: ${checksum.slice(0, 12)}...${unchanged ? ', unchanged' : ''})`,
    });

    res.status(201).json({ ...serializeBackup(backup), unchanged });
  })
);

/** Devices with an SSH pull running, so a double click does not open two sessions. */
const inFlight = new Set<string>();

/**
 * POST /api/backups/:id/restore
 *
 * Rolls the archive back: the stored config becomes the device's current config in
 * NetMonitor. It is NOT pushed to the hardware — someone still has to apply it on the
 * device. The syslog entry says so, so the audit trail is not misleading.
 */
backupsRouter.post(
  '/:id/restore',
  asyncHandler(async (req: AuthedRequest, res) => {
    const backup = await prisma.backup.findUnique({ where: { id: req.params.id } });
    if (!backup) throw new HttpError(404, 'Backup not found', 'NOT_FOUND');

    const author = authorOf(req.user!);
    const timestamp = nowTimestamp();

    if (backup.deviceId) {
      await prisma.device.update({
        where: { id: backup.deviceId },
        data: { config: backup.configContent, updatedAt: timestamp },
      });
    }

    await writeLog({
      severity: 'Notice',
      host: backup.deviceName,
      ip: backup.deviceIp,
      tag: '%CFG-5-RESTORE_STAGED',
      message:
        `Configuration rolled back to [${backup.versionTag}] by ${author} in NetMonitor. ` +
        'Apply it on the device to take effect.',
    });

    res.json({
      success: true,
      appliedToDevice: false,
      message: 'The archived config is now the recorded config. Apply it on the device to take effect.',
    });
  })
);

backupsRouter.delete(
  '/:id',
  asyncHandler(async (req: AuthedRequest, res) => {
    const backup = await prisma.backup.findUnique({ where: { id: req.params.id } });
    if (!backup) throw new HttpError(404, 'Backup not found', 'NOT_FOUND');

    await prisma.backup.delete({ where: { id: backup.id } });
    await writeLog({
      severity: 'Warning',
      host: backup.deviceName,
      ip: backup.deviceIp,
      tag: '%CFG-4-BACKUP_DELETED',
      message: `Backup [${backup.versionTag}] from ${backup.timestamp} deleted by ${authorOf(req.user!)}`,
    });
    res.json({ success: true });
  })
);
