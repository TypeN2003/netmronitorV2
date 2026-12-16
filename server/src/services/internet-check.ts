import { prisma } from '../prisma.js';
import { nowTimestamp, parseTimestamp } from '../utils/time.js';
import { ping } from '../utils/ping.js';
import { writeLog } from './logs.js';
import { ALERT_CATEGORY, autoResolveAlerts, raiseAlert } from './alerts.js';
import { CENTERED_NODE_X, INTERNET_NODE_Y, INTERNET_TIER, withInternetBandShift } from './topology.js';

/**
 * Internet reachability (ทก. 2.3.4.1 WAN/ISP layer, 2.3.11 alert conditions).
 *
 * Every full poll cycle pings a few well-known public addresses (default Cloudflare
 * 1.1.1.1 and Google 8.8.8.8, editable in Settings). The Internet counts as down only
 * when none of them answer, and only after two cycles in a row, so one lost packet
 * does not page anyone. The result is shown as one "Internet" node on the topology
 * map and raised as one Critical "Internet Down" alert, closed again with the
 * outage duration when any target answers.
 *
 * Up / down only: the user chose not to warn about a slow Internet (2026-12-17).
 * The pings leave through NetMonitor's own default route, so they measure the
 * Internet as seen from the NetMonitor machine.
 */

export const DEFAULT_INTERNET_TARGETS = ['1.1.1.1', '8.8.8.8'];
export const INTERNET_NODE_ID = 'node-internet';
export const INTERNET_HOST = 'Internet';

const FAILS_BEFORE_ALERT = 2;

/** null (never saved) = the defaults; '' = the check is switched off. */
export const internetTargetsOf = (stored: string | null | undefined): string[] =>
  stored === null || stored === undefined
    ? DEFAULT_INTERNET_TARGETS
    : stored
        .split(/[\s,]+/)
        .map(s => s.trim())
        .filter(Boolean);

// In memory, like pendingUnreachable in poller.ts: a restart starts counting again
let failStreak = 0;
let downSince: string | null = null;

const durationText = (since: string): string => {
  const minutes = Math.max(1, Math.round((Date.now() - parseTimestamp(since)) / 60000));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** Remove the Internet node and its links (the band goes with it, see withInternetBandShift). */
const removeInternetNode = () =>
  withInternetBandShift(async () => {
    await prisma.$transaction([
      prisma.topologyLink.deleteMany({ where: { OR: [{ source: INTERNET_NODE_ID }, { target: INTERNET_NODE_ID }] } }),
      prisma.topologyNode.deleteMany({ where: { id: INTERNET_NODE_ID } }),
    ]);
  });

/**
 * Create, update or remove the Internet node so the map matches the settings.
 * It sits in tier 0, the "1. ISP / Internet" band above Router. The band exists only
 * while tier 0 has a node, so adding or removing it moves the rest of the map.
 */
const syncInternetNode = async (targets: string[], status: 'online' | 'offline' | null): Promise<void> => {
  const existing = await prisma.topologyNode.findUnique({ where: { id: INTERNET_NODE_ID } });

  if (targets.length === 0) {
    if (existing) await removeInternetNode();
    return;
  }

  const ip = targets.join(', ');
  if (!existing || existing.tier !== INTERNET_TIER) {
    // New, or still in the Router row where the first version put it: centre it in its own band
    const place = { tier: INTERNET_TIER, x: CENTERED_NODE_X, y: INTERNET_NODE_Y };
    await withInternetBandShift(async () => {
      if (existing) {
        await prisma.topologyNode.update({ where: { id: INTERNET_NODE_ID }, data: { ...place, ip, ...(status ? { status } : {}) } });
      } else {
        await prisma.topologyNode.create({
          data: { id: INTERNET_NODE_ID, label: INTERNET_HOST, ip, type: 'wan', status: status ?? 'online', ...place },
        });
      }
    });
    return;
  }

  const next = { ip, ...(status ? { status } : {}) };
  if (existing.ip !== next.ip || (status && existing.status !== status)) {
    await prisma.topologyNode.update({ where: { id: INTERNET_NODE_ID }, data: next });
  }
};

/**
 * Deleting the Internet node on the map means "stop checking": otherwise the next cycle
 * would put it straight back. Turns the check off (empty targets), drops the node and
 * closes an open Internet Down alert without a Telegram message. Settings turns it on again.
 */
export const switchInternetCheckOff = async (author: string): Promise<void> => {
  await prisma.settings.update({ where: { id: 1 }, data: { internetTargets: '' } });
  failStreak = 0;
  downSince = null;
  await autoResolveAlerts(INTERNET_HOST, ALERT_CATEGORY.internetDown, 'Internet check switched off', undefined, {
    notify: false,
  });
  await removeInternetNode();
  await writeLog({
    severity: 'Notice',
    host: 'NetMonitor-Core',
    ip: '',
    tag: '%NETMON-5-INTERNET_TARGETS_CHANGED',
    message: `${author} removed the Internet node from the map, which switched the Internet check off`,
  });
};

/**
 * Ping the targets. Called once per full cycle, alongside the device probes, so it adds
 * no loop of its own (ทก. 2.4.6). Returns whether any target answered, or null when the
 * check is off.
 */
export const probeInternet = async (
  storedTargets: string | null | undefined,
  timeoutMs: number
): Promise<{ targets: string[]; alive: boolean | null }> => {
  const targets = internetTargetsOf(storedTargets);
  if (targets.length === 0) return { targets, alive: null };
  const results = await Promise.all(targets.map(ip => ping(ip, timeoutMs)));
  return { targets, alive: results.some(r => r.alive) };
};

/**
 * Turn a probe into node status, alert and log.
 * `quiet` = NetMonitor reached none of its own devices either (Monitoring Path Lost is
 * already raised); the Internet alert is held back then, the cause is closer to home.
 */
export const applyInternetResult = async (
  probe: { targets: string[]; alive: boolean | null },
  quiet: boolean
): Promise<void> => {
  const { targets, alive } = probe;

  if (alive === null) {
    // Switched off: forget any outage and close its alert quietly
    failStreak = 0;
    if (downSince) {
      downSince = null;
      await autoResolveAlerts(INTERNET_HOST, ALERT_CATEGORY.internetDown, 'Internet check switched off', undefined, {
        notify: false,
      });
    }
    await syncInternetNode(targets, null);
    return;
  }

  const ip = targets.join(', ');

  if (alive) {
    failStreak = 0;
    await syncInternetNode(targets, 'online');
    const since = downSince;
    downSince = null;
    // Also run without `since`: an alert left open by a restart mid-outage still closes
    const closed = await autoResolveAlerts(
      INTERNET_HOST,
      ALERT_CATEGORY.internetDown,
      since
        ? `Internet reachable again after ${durationText(since)} (down since ${since})`
        : 'Internet reachable again'
    );
    if (since || closed > 0) {
      await writeLog({
        severity: 'Notice',
        host: INTERNET_HOST,
        ip,
        tag: '%NETMON-5-INTERNET_UP',
        message: since
          ? `Internet reachable again (${ip}), down for ${durationText(since)} since ${since}`
          : `Internet reachable again (${ip})`,
      });
    }
    return;
  }

  failStreak += 1;
  await syncInternetNode(targets, 'offline');
  if (failStreak < FAILS_BEFORE_ALERT || downSince || quiet) return;

  downSince = nowTimestamp();
  await raiseAlert({
    deviceName: INTERNET_HOST,
    deviceIp: ip,
    severity: 'critical',
    category: ALERT_CATEGORY.internetDown,
    message: `None of the Internet check targets (${ip}) answered ping for ${FAILS_BEFORE_ALERT} poll cycles in a row. The ISP link, the WAN router or the firewall is the likely cause.`,
    messageTh: `Ping ปลายทางภายนอก (${ip}) ไม่ได้เลยติดกัน ${FAILS_BEFORE_ALERT} รอบ อินเทอร์เน็ตของเครือข่ายน่าจะใช้งานไม่ได้ ตรวจสอบสายจาก ISP, Router ขาออก หรือ Firewall`,
  });
  await writeLog({
    severity: 'Critical',
    host: INTERNET_HOST,
    ip,
    tag: '%NETMON-2-INTERNET_DOWN',
    message: `No Internet check target answered ping (${ip}) for ${FAILS_BEFORE_ALERT} cycles`,
  });
};
