import type { AccessPoint } from '@prisma/client';
import { prisma } from '../prisma.js';
import { env } from '../env.js';
import { ping } from '../utils/ping.js';
import { nowTimestamp } from '../utils/time.js';
import { ALERT_CATEGORY, autoResolveAlerts, raiseAlert } from './alerts.js';
import { writeLogs, type LogInput } from './logs.js';

export interface ApProbeResult {
  up: boolean;
  responseMs: number;
  error?: string;
}

/**
 * Is this AP alive? One ICMP echo per AP per polling cycle.
 *
 * APs are the one place NetMonitor uses ICMP instead of SNMP: the faculty's RUCKUS APs
 * are managed from the cloud, so an AP only needs an IP to be watched. One ping every
 * cycle (5 minutes by default) is far from the constant pinging the interviews warned
 * about (ทก. 2.4.6).
 */
export const probeAccessPoint = async (ip: string, timeoutMs: number): Promise<ApProbeResult> => {
  const result = await ping(ip, timeoutMs);
  return { up: result.alive, responseMs: result.rttMs, error: result.error };
};

/**
 * Store a probe result and raise / resolve "Access Point Down" (ทก. 2.3.11.1.5).
 *
 * Same rule as devices: only the transition from up to down alerts, so an AP that was
 * added with a wrong IP and never answered does not fire a Warning.
 */
export interface ApplyProbeOptions {
  /**
   * NetMonitor itself has lost the network (every device failed this cycle): store the
   * status, but leave the alert to the single "Monitoring Path Lost" one and report the
   * AP through onSuppressed so it is alerted if it is still down once contact returns.
   */
  quiet?: boolean;
  onSuppressed?: (apId: string) => void;
}

export const applyProbe = async (
  ap: AccessPoint,
  probe: ApProbeResult,
  options: ApplyProbeOptions = {}
): Promise<AccessPoint> => {
  const at = nowTimestamp();
  const updated = await prisma.accessPoint.update({
    where: { id: ap.id },
    data: {
      status: probe.up ? 'online' : 'offline',
      pingMs: probe.up ? Math.round(probe.responseMs * 10) / 10 : 0,
      lastPolledAt: at,
      lastError: probe.error ?? null,
      ...(probe.up ? { lastSeen: at } : {}),
    },
  });

  const logs: LogInput[] = [];
  if (!probe.up && ap.status === 'online' && options.quiet) {
    options.onSuppressed?.(ap.id);
  } else if (!probe.up && ap.status === 'online') {
    await raiseAlert({
      deviceName: ap.name,
      deviceIp: ap.ip,
      severity: 'warning',
      category: ALERT_CATEGORY.apDown,
      message: `Access point stopped answering ping: ${probe.error}`,
      messageTh: `จุดกระจายสัญญาณ ${ap.name} ไม่ตอบ ping: ${probe.error}`,
    });
    logs.push({
      facility: 'WIRELESS',
      severity: 'Warning',
      host: ap.name,
      ip: ap.ip,
      tag: '%NETMON-4-AP_DOWN',
      message: `Access point down: ${probe.error}`,
    });
  } else if (probe.up && ap.status !== 'online') {
    await autoResolveAlerts(ap.name, ALERT_CATEGORY.apDown, `Access point answering ping again (${probe.responseMs} ms)`);
    logs.push({
      facility: 'WIRELESS',
      severity: 'Notice',
      host: ap.name,
      ip: ap.ip,
      tag: '%NETMON-5-AP_UP',
      message: `Access point up (ping ${probe.responseMs} ms)`,
    });
  }
  await writeLogs(logs);
  return updated;
};

/** Ping every enabled AP, a few at a time. Runs at the end of each full poll cycle. */
export const pollAccessPoints = async (timeoutMs: number, options: ApplyProbeOptions = {}): Promise<void> => {
  const queue = await prisma.accessPoint.findMany({ where: { pollEnabled: true } });
  const workers = Array.from({ length: Math.min(env.snmp.concurrency * 2, queue.length) }, async () => {
    for (let ap = queue.shift(); ap; ap = queue.shift()) {
      await applyProbe(ap, await probeAccessPoint(ap.ip, timeoutMs), options);
    }
  });
  await Promise.all(workers);
};
