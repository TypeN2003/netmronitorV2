import type { AlertSeverity } from './alerts.js';

/**
 * Notification rules: "is this severe enough to send?" and "have we already said
 * this recently?", kept apart from the Telegram transport.
 */

/** Severity as an order, so a channel can require "this level or worse". */
const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

export const meetsMinimumSeverity = (severity: AlertSeverity, minimum: string): boolean =>
  SEVERITY_RANK[severity] >= (SEVERITY_RANK[minimum as AlertSeverity] ?? 0);

/**
 * When each channel last said something about a given device and category.
 *
 * A link that flaps would otherwise notify on every transition. The key includes the
 * channel. Kept in memory on purpose: after a restart the first event of each kind
 * is worth announcing again.
 */
const lastSentAt = new Map<string, number>();

export const cooldownKey = (channel: string, kind: 'alert' | 'recovery', device: string, category: string): string =>
  `${channel}:${kind}:${device}:${category}`;

/** True when this key was used within the cooldown window, so the caller should stay quiet. */
export const withinCooldown = (key: string, cooldownMinutes: number): boolean => {
  if (cooldownMinutes <= 0) return false;
  const previous = lastSentAt.get(key);
  if (previous === undefined) return false;
  return Date.now() - previous < cooldownMinutes * 60_000;
};

export const markSent = (key: string): void => {
  lastSentAt.set(key, Date.now());
};

/**
 * Serialise one channel's sends.
 *
 * A poll cycle can finish several alerts at once, and Telegram dislikes bursts.
 */
export const createSendQueue = (gapMs: number) => {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.then(
      () => new Promise(resolve => setTimeout(resolve, gapMs)),
      () => new Promise(resolve => setTimeout(resolve, gapMs))
    );
    return next;
  };
};

/** What a channel needs to describe an alert, in both languages the UI uses. */
export interface NotificationPayload {
  deviceName: string;
  deviceIp: string;
  severity: AlertSeverity;
  category: string;
  categoryTh?: string;
  message: string;
  messageTh?: string;
  timestamp: string;
  /** An open alert got more severe: sent even inside the cooldown window */
  escalated?: boolean;
}

export const SEVERITY_TH: Record<AlertSeverity, string> = {
  critical: 'วิกฤต',
  warning: 'เตือน',
  info: 'ข้อมูล',
};
