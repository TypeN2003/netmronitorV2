import { prisma } from '../prisma.js';
import { uid } from '../utils/id.js';
import { nowTimestamp } from '../utils/time.js';
import { events } from './events.js';
import { writeLog } from './logs.js';
import { notifyAlert, notifyRecovery } from './telegram.js';
import { SEVERITY_TH } from './notify-policy.js';

/** The three levels the Alerts page renders. Syslog severities are a separate scale. */
export type AlertSeverity = 'critical' | 'warning' | 'info';

export const ALERT_CATEGORY = {
  resource: 'High Resource Exhaustion',
  unreachable: 'Device Unreachable',
  // Answers ICMP ping but not SNMP: the box is up, the agent / community / ACL is not (ทก. 2.4.2.1-2)
  snmpSilent: 'SNMP Not Responding',
  portDown: 'Port State Change',
  temperature: 'High Temperature',
  traffic: 'High Traffic',
  apDown: 'Access Point Down',
  // Every device failed ping + SNMP in the same cycle: NetMonitor's own link or the switch
  // it sits behind is down. One alert replaces one per device (see executeCycle).
  monitoringLost: 'Monitoring Path Lost',
  // No public check target (1.1.1.1, 8.8.8.8 ...) answered ping: see services/internet-check.ts
  internetDown: 'Internet Down',
} as const;

/** Thai copy for the categories the collector raises, used by alertText(alert, lang). */
const CATEGORY_TH: Record<string, string> = {
  [ALERT_CATEGORY.resource]: 'ทรัพยากรเครื่องใช้งานสูงเกินเกณฑ์',
  [ALERT_CATEGORY.unreachable]: 'ติดต่ออุปกรณ์ไม่ได้',
  [ALERT_CATEGORY.snmpSilent]: 'Ping ได้แต่ SNMP ไม่ตอบ',
  [ALERT_CATEGORY.portDown]: 'พอร์ตเชื่อมต่อหลุด (Down)',
  [ALERT_CATEGORY.temperature]: 'อุณหภูมิอุปกรณ์สูงเกินเกณฑ์',
  [ALERT_CATEGORY.traffic]: 'ปริมาณทราฟฟิกสูงเกินเกณฑ์',
  [ALERT_CATEGORY.apDown]: 'จุดกระจายสัญญาณไร้สายไม่ตอบ (Down)',
  [ALERT_CATEGORY.monitoringLost]: 'NetMonitor ติดต่ออุปกรณ์ไม่ได้ทั้งหมด',
  [ALERT_CATEGORY.internetDown]: 'อินเทอร์เน็ตใช้งานไม่ได้',
};

export interface RaiseAlertInput {
  deviceName: string;
  deviceIp: string;
  severity: AlertSeverity;
  category: string;
  /** A port name or "VLAN 30" when the alert is about part of the device; omit for the device itself. */
  subject?: string;
  message: string;
  messageTh?: string;
}

const SEVERITY_ORDER: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

/**
 * An open alert got worse (e.g. temperature from the threshold to threshold + 20,
 * CPU from 85 % to 95 %). Same row, new level and message; Telegram is told straight
 * away, past the per-category cooldown, because a level change is new information.
 */
const escalateAlert = async (id: string, input: RaiseAlertInput): Promise<string> => {
  const timestamp = nowTimestamp();
  const alert = await prisma.alert.update({
    where: { id },
    data: {
      severity: input.severity,
      message: input.message,
      messageTh: input.messageTh,
      // An acknowledged Warning that became Critical needs someone to look again
      status: 'active',
      acknowledgedBy: null,
      acknowledgedAt: null,
    },
  });

  events.publish({
    type: 'alert',
    at: timestamp,
    alertId: alert.id,
    severity: alert.severity,
    deviceName: alert.deviceName,
    message: alert.message,
  });

  void notifyAlert({
    deviceName: alert.subject ? `${alert.deviceName} ${alert.subject}` : alert.deviceName,
    deviceIp: alert.deviceIp,
    severity: alert.severity as AlertSeverity,
    category: alert.category,
    categoryTh: alert.categoryTh ?? undefined,
    message: `Escalated to ${alert.severity}: ${alert.message}`,
    messageTh: `ระดับเพิ่มขึ้นเป็น${SEVERITY_TH[alert.severity as AlertSeverity]}: ${alert.messageTh ?? alert.message}`,
    timestamp,
    escalated: true,
  });

  return alert.id;
};

/**
 * Raise an alert unless the same device already has an open one in the same category.
 * If the open one is less severe than this, it is escalated instead (see escalateAlert).
 *
 * Without the de-duplication a device sitting at 90% CPU would open a new alert on
 * every poll cycle, which is what the frontend logic already guards against.
 */
export const raiseAlert = async (input: RaiseAlertInput): Promise<string | null> => {
  const existing = await prisma.alert.findFirst({
    where: {
      deviceName: input.deviceName,
      category: input.category,
      subject: input.subject ?? null,
      status: { not: 'resolved' },
    },
    select: { id: true, severity: true },
  });
  if (existing) {
    // Same problem, but worse: a Warning at 72 °C that reaches 90 °C (threshold + 20)
    // must not stay a quiet Warning. Raise the open alert to the new level, put it back
    // to active if someone had acknowledged it, and notify right away.
    if (SEVERITY_ORDER[input.severity] <= SEVERITY_ORDER[existing.severity as AlertSeverity]) return null;
    return escalateAlert(existing.id, input);
  }

  const timestamp = nowTimestamp();
  const alert = await prisma.alert.create({
    data: {
      id: uid('alt'),
      timestamp,
      deviceName: input.deviceName,
      deviceIp: input.deviceIp,
      severity: input.severity,
      category: input.category,
      subject: input.subject ?? null,
      message: input.message,
      categoryTh: CATEGORY_TH[input.category],
      messageTh: input.messageTh,
      status: 'active',
    },
  });

  events.publish({
    type: 'alert',
    at: timestamp,
    alertId: alert.id,
    severity: alert.severity,
    deviceName: alert.deviceName,
    message: alert.message,
  });

  // Fire and forget on every channel: a notification must never hold up or fail
  // the poll cycle, and one channel failing must not stop the others.
  const payload = {
    deviceName: alert.subject ? `${alert.deviceName} ${alert.subject}` : alert.deviceName,
    deviceIp: alert.deviceIp,
    severity: alert.severity as AlertSeverity,
    category: alert.category,
    categoryTh: alert.categoryTh ?? undefined,
    message: alert.message,
    messageTh: alert.messageTh ?? undefined,
    timestamp: alert.timestamp,
  };
  void notifyAlert(payload);

  return alert.id;
};

/**
 * Close every open alert a device has in one category, e.g. when it answers SNMP
 * again or drops back under the CPU threshold.
 *
 * `subject` narrows it to one port / VLAN; leave it out for the device-level alert.
 * `options.notify: false` closes the alert without the "back to normal" Telegram message,
 * for a partial recovery (e.g. ping answers again but SNMP is still silent).
 */
export const autoResolveAlerts = async (
  deviceName: string,
  category: string,
  reason: string,
  subject?: string,
  options: { notify?: boolean } = {}
): Promise<number> => {
  const open = await prisma.alert.findMany({
    where: { deviceName, category, subject: subject ?? null, status: { not: 'resolved' } },
    select: { id: true, deviceIp: true },
  });
  if (open.length === 0) return 0;

  const timestamp = nowTimestamp();
  await prisma.alert.updateMany({
    where: { id: { in: open.map(a => a.id) } },
    data: { status: 'resolved', resolvedAt: timestamp },
  });

  await prisma.alertNote.createMany({
    data: open.map(alert => ({
      id: uid('note'),
      alertId: alert.id,
      author: 'NetMonitor Collector',
      role: 'Admin',
      timestamp,
      text: reason,
    })),
  });

  await writeLog({
    severity: 'Notice',
    host: deviceName,
    ip: open[0]?.deviceIp ?? '',
    tag: '%ALARM-5-AUTO_CLEARED',
    message: `${open.length} alert(s) in "${category}"${subject ? ` (${subject})` : ''} auto-resolved: ${reason}`,
  });

  const recovery = {
    deviceName: subject ? `${deviceName} ${subject}` : deviceName,
    deviceIp: open[0]?.deviceIp ?? '',
    category,
    categoryTh: CATEGORY_TH[category],
    reason,
  };
  if (options.notify !== false) {
    void notifyRecovery(recovery);
  }

  return open.length;
};
