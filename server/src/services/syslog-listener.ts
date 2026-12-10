/**
 * Syslog receiver on UDP (default 514) - ทก. 2.3.7.4 Event Logs.
 *
 * Devices send their own log lines (`logging host <server>`), which land in the same
 * Syslog table the poller writes to, so the Event Log page shows both side by side.
 *
 * - Only registered devices / APs are accepted, matched by source IP. Anything else is
 *   dropped and counted: an open UDP port must not let any host fill the database.
 * - Writes are batched (one createMany per second) so a burst of link flaps does not
 *   turn into hundreds of database writes and SSE refetches.
 * - The receive time is stored, not the device's clock: lab switches often have no NTP
 *   and report 1993. The device timestamp stays visible inside the message.
 */
import dgram from 'node:dgram';
import { prisma } from '../prisma.js';
import { env } from '../env.js';
import { writeLogs, type LogInput, type SyslogSeverity } from './logs.js';
import { events } from './events.js';
import { nowTimestamp } from '../utils/time.js';

const SEVERITY_BY_CODE: SyslogSeverity[] = [
  'Emergency',
  'Alert',
  'Critical',
  'Error',
  'Warning',
  'Notice',
  'Info',
  'Info', // 7 = Debug: the Event Log has no Debug level; devices are set to "logging trap informational"
];

const FACILITY_BY_CODE = [
  'KERN', 'USER', 'MAIL', 'DAEMON', 'AUTH', 'SYSLOG', 'LPR', 'NEWS', 'UUCP', 'CRON', 'AUTHPRIV', 'FTP',
  'NTP', 'AUDIT', 'ALERT', 'CLOCK', 'LOCAL0', 'LOCAL1', 'LOCAL2', 'LOCAL3', 'LOCAL4', 'LOCAL5', 'LOCAL6', 'LOCAL7',
];

const MAX_MESSAGE = 1024;
const MAX_BUFFER = 2000;
const FLUSH_MS = 1000;
const SOURCE_REFRESH_MS = 60_000;

export interface ParsedSyslog {
  severity: SyslogSeverity;
  facility: string;
  tag: string;
  message: string;
}

/**
 * Parse one datagram. Handles the Cisco IOS / RFC 3164 shape
 *   <189>57: *Dec  9 13:40:01.123 ICT: %LINK-3-UPDOWN: Interface Gi1/0/4, changed state to down
 * and RFC 5424
 *   <34>1 2026-12-09T13:40:01+07:00 host app - - - text
 */
export const parseSyslog = (raw: string): ParsedSyslog | null => {
  const text = raw.replace(/[\r\n\0]+$/g, '').trim();
  const pri = /^<(\d{1,3})>/.exec(text);
  if (!pri) return null;
  const code = Number(pri[1]);
  if (code > 191) return null;

  let rest = text.slice(pri[0].length);
  let severity = SEVERITY_BY_CODE[code & 7];
  let facility = FACILITY_BY_CODE[code >> 3] ?? 'LOCAL7';
  let tag = 'SYSLOG';

  // RFC 5424: version, timestamp, host, app, procid, msgid, structured-data
  const v5424 = /^1 \S+ \S+ (\S+) \S+ \S+ (?:-|\[.*?\]) ?(.*)$/s.exec(rest);
  if (v5424) {
    if (v5424[1] !== '-') tag = v5424[1];
    rest = v5424[2];
  }

  // Cisco mnemonic: %FACILITY-SEVERITY-MNEMONIC: text. Its severity digit is the one IOS meant.
  const mnemonic = /%([A-Z0-9_]+)-(\d)-([A-Z0-9_]+):\s*(.*)$/s.exec(rest);
  if (mnemonic) {
    facility = mnemonic[1];
    severity = SEVERITY_BY_CODE[Number(mnemonic[2])] ?? severity;
    tag = `%${mnemonic[1]}-${mnemonic[2]}-${mnemonic[3]}`;
    rest = mnemonic[4];
  } else if (!v5424) {
    // RFC 3164 without a mnemonic: drop "seq:" and "timestamp [hostname]", keep "program: text".
    // A hostname only ever follows a timestamp (RFC 3164 HEADER = TIMESTAMP HOSTNAME).
    rest = rest.replace(/^\d+:\s*/, '');
    const stamp = /^[*.]?[A-Z][a-z]{2}\s+\d+\s+[\d:.]+(?:\s+[A-Z]{2,5}:|:)?\s+/.exec(rest);
    if (stamp) {
      rest = rest.slice(stamp[0].length);
      if (!stamp[0].trimEnd().endsWith(':')) rest = rest.replace(/^\S+\s+(?=\S+?(?:\[\d+\])?:\s)/, '');
    }
    const program = /^(\S+?)(?:\[\d+\])?:\s+(.*)$/s.exec(rest);
    if (program && program[1].length <= 48) {
      tag = program[1];
      rest = program[2];
    }
  }

  const message = rest.trim().slice(0, MAX_MESSAGE);
  if (!message) return null;
  return { severity, facility: facility.slice(0, 32), tag: tag.slice(0, 64), message };
};

// ---------------------------------------------------------------- listener state

interface ListenerStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  error: string | null;
  received: number;
  stored: number;
  droppedUnknown: number;
  droppedMalformed: number;
  lastReceivedAt: string | null;
  /** Up to 10 source IPs that were dropped, so the Settings card can say who is knocking */
  unknownSources: string[];
}

const status: ListenerStatus = {
  enabled: env.syslog.enabled,
  listening: false,
  port: env.syslog.port,
  error: null,
  received: 0,
  stored: 0,
  droppedUnknown: 0,
  droppedMalformed: 0,
  lastReceivedAt: null,
  unknownSources: [],
};

let socket: dgram.Socket | null = null;
let flushTimer: NodeJS.Timeout | null = null;
let sourceTimer: NodeJS.Timeout | null = null;
let sources = new Map<string, string>(); // ip -> device / AP name
let buffer: LogInput[] = [];

export const getSyslogListenerStatus = (): ListenerStatus => ({ ...status, unknownSources: [...status.unknownSources] });

/** Registered devices and APs, by IP. Refreshed every minute and whenever a device changes. */
const refreshSources = async (): Promise<void> => {
  const [devices, aps] = await Promise.all([
    prisma.device.findMany({ select: { ip: true, name: true } }),
    prisma.accessPoint.findMany({ select: { ip: true, name: true } }),
  ]);
  const next = new Map<string, string>();
  for (const ap of aps) next.set(ap.ip, ap.name);
  for (const device of devices) next.set(device.ip, device.name);
  sources = next;
};

const flush = async (): Promise<void> => {
  if (buffer.length === 0) return;
  const batch = buffer;
  buffer = [];
  try {
    await writeLogs(batch);
    status.stored += batch.length;
  } catch (error) {
    console.error('[syslog] could not store', batch.length, 'entries:', error instanceof Error ? error.message : error);
  }
};

const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo): void => {
  status.received += 1;
  // IPv4-mapped IPv6 ("::ffff:10.10.99.1") when the socket is dual-stack
  const ip = rinfo.address.replace(/^::ffff:/, '');
  const host = sources.get(ip);
  if (!host) {
    status.droppedUnknown += 1;
    if (!status.unknownSources.includes(ip) && status.unknownSources.length < 10) status.unknownSources.push(ip);
    return;
  }
  const parsed = parseSyslog(msg.toString('utf8'));
  if (!parsed) {
    status.droppedMalformed += 1;
    return;
  }
  status.lastReceivedAt = nowTimestamp();
  if (buffer.length >= MAX_BUFFER) return; // the database is behind; drop rather than grow without bound
  buffer.push({ ...parsed, host, ip, timestamp: status.lastReceivedAt });
};

export const startSyslogListener = (): void => {
  if (!env.syslog.enabled || socket) return;

  void refreshSources().catch(error => console.error('[syslog] source refresh failed:', error));
  sourceTimer = setInterval(() => void refreshSources().catch(() => undefined), SOURCE_REFRESH_MS);
  events.subscribe(event => {
    if (event.type === 'device' || event.type === 'wireless') void refreshSources().catch(() => undefined);
  });
  flushTimer = setInterval(() => void flush(), FLUSH_MS);

  // No reuseAddr: on Windows it lets a second NetMonitor (or a test instance) bind the same
  // port, and the OS then hands each datagram to either one. EADDRINUSE is the honest answer.
  socket = dgram.createSocket({ type: 'udp4' });
  socket.on('message', onMessage);
  socket.on('error', error => {
    status.listening = false;
    status.error =
      (error as NodeJS.ErrnoException).code === 'EACCES'
        ? `Permission denied on udp/${env.syslog.port}. Ports below 1024 need root on Linux: run with CAP_NET_BIND_SERVICE or set SYSLOG_PORT=5514.`
        : (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
          ? `udp/${env.syslog.port} is already used by another program (another syslog server?).`
          : error.message;
    console.error(`[syslog] ${status.error}`);
    socket?.close();
    socket = null;
  });
  socket.on('listening', () => {
    status.listening = true;
    status.error = null;
    console.log(`[syslog] listening on udp/${env.syslog.port} (accepting registered devices and APs only)`);
  });
  socket.bind(env.syslog.port, env.syslog.bindAddress);
};

export const stopSyslogListener = async (): Promise<void> => {
  if (flushTimer) clearInterval(flushTimer);
  if (sourceTimer) clearInterval(sourceTimer);
  flushTimer = sourceTimer = null;
  socket?.close();
  socket = null;
  status.listening = false;
  await flush();
};
