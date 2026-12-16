import { Router } from 'express';
import { setIdleTimeoutMinutes } from '../services/session-activity.js';
import { z } from 'zod';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import { authorOf, requireAuth, requireOperator, requirePermission, type AuthedRequest } from '../middleware/auth.js';
import { serializeSettings, serializeSettingsForRole } from '../services/serialize.js';
import { getSettings } from '../services/settings.js';
import { writeLog } from '../services/logs.js';
import { events } from '../services/events.js';
import { nowTimestamp } from '../utils/time.js';
import { sendTestMessage } from '../services/telegram.js';
import { HttpError } from '../middleware/auth.js';
import { internetTargetsOf } from '../services/internet-check.js';

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export const settingsRouter = Router();

settingsRouter.use(requireAuth);

settingsRouter.get(
  '/',
  asyncHandler(async (req: AuthedRequest, res) => {
    // Viewer gets thresholds + interval only (see serializeSettingsForRole)
    res.json(serializeSettingsForRole(await getSettings(), req.user!.role));
  })
);

/**
 * PATCH /api/settings
 *
 * Fields that really change behaviour:
 *   snmpInterval  — how often the collector polls (minimum 15 s, enforced here and in the poller)
 *   pingTimeoutMs — how long one SNMP request waits before the device counts as unreachable
 *   *Threshold    — CPU / RAM / temperature / port utilisation / VLAN traffic alert limits,
 *                   read by the poller on every cycle
 *   notifyAdminLogin — Telegram whenever any account signs in (name kept from when it was Admin-only)
 *
 *   telegram*     — real Telegram notifications for alerts and recoveries
 *
 * Still inert, stored only: packetLossThreshold. sessionTimeoutMinutes is the idle timeout
 * (services/session-activity.ts).
 * Token lifetime comes from JWT_EXPIRES_IN in server/.env.
 */
settingsRouter.patch(
  '/',
  requireOperator,
  requirePermission('canModifySettings'),
  asyncHandler(async (req: AuthedRequest, res) => {
    const schema = z.object({
      snmpInterval: z.number().int().min(15, 'Polling any faster than 15 s floods the network').max(86400).optional(),
      pingTimeoutMs: z.number().int().min(200).max(60000).optional(),
      packetLossThreshold: z.number().int().min(0).max(100).optional(),
      cpuThreshold: z.number().int().min(1).max(100).optional(),
      ramThreshold: z.number().int().min(1).max(100).optional(),
      tempThreshold: z.number().int().min(20).max(150).optional(),
      portUtilThreshold: z.number().int().min(1).max(100).optional(),
      vlanTrafficThresholdMbps: z.number().int().min(0).max(1_000_000).optional(),
      notifyAdminLogin: z.boolean().optional(),
      // Empty string means "keep the stored token"; the UI never receives it back
      telegramBotToken: z.string().max(200).optional(),
      telegramChatId: z.string().max(100).optional(),
      telegramEnabled: z.boolean().optional(),
      telegramNotifyRecovery: z.boolean().optional(),
      telegramMinSeverity: z.enum(['info', 'warning', 'critical']).optional(),
      telegramCooldownMinutes: z.number().int().min(0).max(1440).optional(),
      sessionTimeoutMinutes: z.number().int().min(1).max(1440).optional(),
      lastGlobalBackup: z.string().max(40).optional(),
      // Comma / space separated IPv4 list for the Internet check; empty = off (ทก. 2.3.11)
      internetTargets: z
        .string()
        .max(200)
        .transform(v => internetTargetsOf(v))
        .refine(list => list.length <= 5, 'At most 5 Internet check targets')
        .refine(list => list.every(ip => IPV4.test(ip)), 'Internet check targets must be IPv4 addresses')
        .transform(list => list.join(','))
        .optional(),
    });
    const input = schema.parse(req.body);

    const before = await getSettings();
    // A blank token field means the operator did not retype it, so keep what we have
    const { telegramBotToken, ...rest } = input;
    const data = {
      ...rest,
      ...(telegramBotToken && telegramBotToken.trim() ? { telegramBotToken: telegramBotToken.trim() } : {}),
    };
    const settings = await prisma.settings.update({ where: { id: 1 }, data });
    setIdleTimeoutMinutes(settings.sessionTimeoutMinutes);

    if (input.snmpInterval && input.snmpInterval !== before.snmpInterval) {
      await writeLog({
        severity: 'Notice',
        host: 'NetMonitor-Core',
        ip: '',
        tag: '%NETMON-5-INTERVAL_CHANGED',
        message: `${authorOf(req.user!)} changed the SNMP polling interval from ${before.snmpInterval}s to ${input.snmpInterval}s`,
      });
    }

    if (input.internetTargets !== undefined && input.internetTargets !== internetTargetsOf(before.internetTargets).join(',')) {
      await writeLog({
        severity: 'Notice',
        host: 'NetMonitor-Core',
        ip: '',
        tag: '%NETMON-5-INTERNET_TARGETS_CHANGED',
        message: input.internetTargets
          ? `${authorOf(req.user!)} set the Internet check targets to ${input.internetTargets}`
          : `${authorOf(req.user!)} switched the Internet check off`,
      });
    }

    events.publish({ type: 'settings', at: nowTimestamp() });
    res.json(serializeSettings(settings));
  })
);

/**
 * POST /api/settings/test-telegram
 *
 * Actually sends a message and reports what Telegram said. Takes an optional token
 * and chat id so credentials can be verified before they are saved; with neither,
 * it uses the stored ones.
 */
settingsRouter.post(
  '/test-telegram',
  requireOperator,
  requirePermission('canModifySettings'),
  asyncHandler(async (req: AuthedRequest, res) => {
    const { telegramBotToken, telegramChatId } = z
      .object({
        telegramBotToken: z.string().max(200).optional(),
        telegramChatId: z.string().max(100).optional(),
      })
      .parse(req.body ?? {});

    const stored = await getSettings();
    const token = telegramBotToken?.trim() || stored.telegramBotToken;
    const chatId = telegramChatId?.trim() || stored.telegramChatId;

    if (!token || !chatId) {
      throw new HttpError(
        400,
        'Enter a bot token and a chat id first, then test.',
        'TELEGRAM_NOT_CONFIGURED'
      );
    }

    const result = await sendTestMessage(token, chatId, authorOf(req.user!));

    await writeLog({
      severity: result.ok ? 'Info' : 'Warning',
      host: 'NetMonitor-Core',
      ip: '',
      tag: result.ok ? '%NOTIFY-6-TELEGRAM_TEST_OK' : '%NOTIFY-4-TELEGRAM_TEST_FAILED',
      message: result.ok
        ? `${authorOf(req.user!)} sent a Telegram test message successfully`
        : `${authorOf(req.user!)} tried a Telegram test message: ${result.error}`,
    });

    // 200 either way: the request succeeded, the result says whether Telegram accepted it
    res.json(result);
  })
);
