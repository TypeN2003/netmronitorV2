import { Router } from 'express';
import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import { HttpError, bearerToken, requireAuth, requireOperator, type AuthedRequest } from '../middleware/auth.js';
import { isSessionIdle } from '../services/session-activity.js';
import { dayMonth, hourMinute, nowTimestamp } from '../utils/time.js';
import { getLastCycleSummary, runPollCycle, summaryForRole } from '../services/poller.js';
import { getSettings } from '../services/settings.js';
import { events } from '../services/events.js';
import { env } from '../env.js';
import { getSyslogListenerStatus } from '../services/syslog-listener.js';

export const telemetryRouter = Router();
telemetryRouter.use(requireAuth);

/**
 * POST /api/telemetry/refresh
 *
 * What the Refresh button calls. Polls every enabled device and returns the summary.
 * Concurrent calls join the cycle already running instead of starting a second one.
 */
telemetryRouter.post(
  '/refresh',
  // Starts a poll cycle against every device: operator action (Viewer pages refresh by refetching)
  requireOperator,
  asyncHandler(async (req: AuthedRequest, res) => {
    const summary = await runPollCycle();
    res.json(summaryForRole(summary, req.user!.role));
  })
);

/** GET /api/telemetry/status — collector health, for the "last sync" line in the header. */
telemetryRouter.get(
  '/status',
  asyncHandler(async (req: AuthedRequest, res) => {
    const [settings, deviceCount, pollableCount, sampleCount] = await Promise.all([
      getSettings(),
      prisma.device.count(),
      prisma.device.count({ where: { pollEnabled: true } }),
      prisma.telemetrySample.count(),
    ]);

    const last = getLastCycleSummary();
    res.json({
      pollerEnabled: env.pollerEnabled,
      intervalSeconds: settings.snmpInterval,
      timeoutMs: settings.pingTimeoutMs > 0 ? settings.pingTimeoutMs : env.snmp.timeoutMs,
      concurrency: env.snmp.concurrency,
      cpuThreshold: settings.cpuThreshold,
      ramThreshold: settings.ramThreshold,
      deviceCount,
      pollableCount,
      sampleCount,
      lastCycle: last ? summaryForRole(last, req.user!.role) : null,
      // Event Log is hidden from Viewer (ทก. 2.3.6), so is the receiver behind it
      syslog: req.user!.role === 'Viewer' ? null : getSyslogListenerStatus(),
      serverTime: nowTimestamp(),
    });
  })
);

/**
 * GET /api/telemetry/history?hours=6&points=6
 *
 * Buckets the stored samples into a fixed number of points for the Dashboard and
 * Statistics charts. Traffic is network-wide (every device summed), CPU and RAM are
 * averaged across devices.
 *
 * Returns the buckets that actually contain data — a freshly installed collector has
 * one point, not six fabricated ones.
 */
telemetryRouter.get(
  '/history',
  asyncHandler(async (req: AuthedRequest, res) => {
    // Up to 30 days (Statistics' longest range); how far back data exists is set by
    // TELEMETRY_RETENTION_HOURS
    const hours = Math.min(720, Math.max(1, Number(req.query.hours) || 6));
    // Longer than a week: one point per calendar day, so each point is "that day"
    const daily = hours > 168;
    const points = daily ? Math.ceil(hours / 24) : Math.min(48, Math.max(2, Number(req.query.points) || 6));
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : undefined;
    // The network-wide graph is Dashboard material every role sees (ทก. 2.3.2.3); one
    // device's CPU / RAM history is deep detail, Admin / Engineer only (ทก. 2.3.6.2.3)
    const role = req.user!.role;
    const operator = role === 'Admin' || role === 'Engineer';
    if (deviceId && !operator) {
      throw new HttpError(403, 'Per-device history requires one of these roles: Admin, Engineer', 'FORBIDDEN_ROLE');
    }

    const until = Date.now();
    let since: number;
    let bucketMs: number;
    if (daily) {
      // Start at local midnight, points - 1 days ago: the last bucket is today so far
      const start = new Date(until);
      start.setHours(0, 0, 0, 0);
      start.setDate(start.getDate() - (points - 1));
      since = start.getTime();
      bucketMs = 24 * 3600 * 1000;
    } else {
      since = until - hours * 3600 * 1000;
      bucketMs = (until - since) / points;
    }
    // Same-day ranges show the time; multi-day ranges need the date too
    const label = (bucket: { startMs: number; endMs: number }): string =>
      daily
        ? dayMonth(new Date(bucket.startMs))
        : hours > 24
          ? `${dayMonth(new Date(bucket.endMs))} ${hourMinute(new Date(bucket.endMs))}`
          : hourMinute(new Date(bucket.endMs));

    const samples = await prisma.telemetrySample.findMany({
      where: {
        takenAtMs: { gte: BigInt(since) },
        ...(deviceId ? { deviceId } : {}),
      },
      orderBy: { takenAtMs: 'asc' },
      select: {
        takenAtMs: true,
        cpu: true,
        ram: true,
        temp: true,
        trafficInMbps: true,
        trafficOutMbps: true,
        pingMs: true,
        takenAt: true,
      },
    });

    interface Bucket {
      startMs: number;
      // The point is labelled with the end of its bucket, not the start (the last point
      // would read up to one bucket behind the clock) and not its newest sample (labels
      // then drift with the poll timing: 22:53, 23:22, 23:53...). The last bucket ends now.
      endMs: number;
      cpu: number[];
      ram: number[];
      temp: number[];
      pingMs: number[];
      // Traffic is summed per poll instant, then averaged over the bucket
      trafficByInstant: Map<string, { inbound: number; outbound: number }>;
    }

    const buckets = new Map<number, Bucket>();
    for (const sample of samples) {
      const takenAtMs = Number(sample.takenAtMs);
      const index = Math.min(points - 1, Math.floor((takenAtMs - since) / bucketMs));
      const startMs = since + index * bucketMs;
      const endMs = index === points - 1 ? until : startMs + bucketMs;
      const fresh: Bucket = { startMs, endMs, cpu: [], ram: [], temp: [], pingMs: [], trafficByInstant: new Map() };
      const bucket = buckets.get(index) ?? fresh;

      bucket.cpu.push(sample.cpu);
      bucket.ram.push(sample.ram);
      // 0 = that device has no readable sensor; averaging it in would drag the line down
      if (sample.temp > 0) bucket.temp.push(sample.temp);
      bucket.pingMs.push(sample.pingMs);

      const instant = bucket.trafficByInstant.get(sample.takenAt) ?? { inbound: 0, outbound: 0 };
      instant.inbound += sample.trafficInMbps;
      instant.outbound += sample.trafficOutMbps;
      bucket.trafficByInstant.set(sample.takenAt, instant);

      buckets.set(index, bucket);
    }

    const mean = (values: number[]): number =>
      values.length === 0 ? 0 : Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 10) / 10;

    const ordered = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, bucket]) => bucket);

    const traffic = ordered.map(bucket => {
      const instants = [...bucket.trafficByInstant.values()];
      const inbound = instants.length === 0 ? 0 : instants.reduce((s, i) => s + i.inbound, 0) / instants.length;
      const outbound = instants.length === 0 ? 0 : instants.reduce((s, i) => s + i.outbound, 0) / instants.length;
      // Busiest single poll in the bucket. The average hides short bursts that the
      // traffic alerts (which look at one poll) do see, so the graph shows both.
      const inboundPeak = instants.reduce((m, i) => Math.max(m, i.inbound), 0);
      const outboundPeak = instants.reduce((m, i) => Math.max(m, i.outbound), 0);
      return {
        time: label(bucket),
        inbound: Math.round(inbound * 10) / 10,
        outbound: Math.round(outbound * 10) / 10,
        inboundPeak: Math.round(inboundPeak * 10) / 10,
        outboundPeak: Math.round(outboundPeak * 10) / 10,
      };
    });

    const resource = ordered.map(bucket => ({
      time: label(bucket),
      cpu: Math.round(mean(bucket.cpu)),
      ram: Math.round(mean(bucket.ram)),
      temp: bucket.temp.length > 0 ? Math.round(mean(bucket.temp)) : null,
      pingMs: mean(bucket.pingMs),
    }));

    res.json({
      unit: 'Mbps',
      hours,
      points: ordered.length,
      sampleCount: samples.length,
      traffic,
      // CPU / RAM / temperature / ping history is device detail (ทก. 2.3.6.2.3): a Viewer
      // gets only the network-wide traffic graph of the Dashboard (ทก. 2.3.2.3)
      resource: operator ? resource : [],
      ...(operator ? {} : { restricted: true as const }),
    });
  })
);

/**
 * GET /api/telemetry/top-ports?limit=5
 *
 * Busiest ports across the whole network — the "top talkers" table on the
 * Statistics page, from live interface counters.
 */
telemetryRouter.get(
  '/top-ports',
  requireOperator,
  asyncHandler(async (req, res) => {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 5));

    const ports = await prisma.port.findMany({
      where: { status: { in: ['up', 'warning', 'error'] } },
      include: { device: { select: { name: true, ip: true, type: true } } },
    });

    const ranked = ports
      .map(port => ({
        deviceName: port.device.name,
        deviceIp: port.device.ip,
        portName: port.name,
        vlan: port.vlan,
        vlanName: port.vlanName,
        inMbps: port.inTrafficMbps,
        outMbps: port.outTrafficMbps,
        totalMbps: Math.round((port.inTrafficMbps + port.outTrafficMbps) * 100) / 100,
        connectedMac: port.connectedMac ?? undefined,
      }))
      .filter(entry => entry.totalMbps > 0)
      .sort((a, b) => b.totalMbps - a.totalMbps)
      .slice(0, limit);

    res.json(ranked);
  })
);

/**
 * GET /api/stream?token=<jwt>
 *
 * Server-sent events, so the browser learns about a finished poll cycle or a new
 * alert immediately instead of waiting for its own timer. EventSource cannot send
 * an Authorization header, which is why requireAuth also accepts ?token=.
 */
export const streamHandler = (req: AuthedRequest, res: import('express').Response): void => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Nginx buffers SSE by default, which delays every event until the connection closes
    'X-Accel-Buffering': 'no',
  });

  const send = (event: unknown): void => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  send({ type: 'hello', at: nowTimestamp(), user: req.user?.name });

  // Every tab shares one event bus, so the role filter has to happen per connection.
  // Alert and syslog events quote device detail (CPU %, SNMP errors) and point at pages
  // a Viewer cannot open (ทก. 2.3.6.2.3); device / telemetry events only carry ids and
  // counts, and the browser refetches through the role-aware routes.
  const operator = req.user?.role === 'Admin' || req.user?.role === 'Engineer';
  const unsubscribe = events.subscribe(event => {
    if (!operator && (event.type === 'alert' || event.type === 'syslog')) return;
    send(event);
  });
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  };

  // Comment frames keep proxies and browsers from dropping an idle connection. Each beat
  // also re-reads the account: the role filter above was decided at connect time, so a
  // stream must not outlive a role change, a suspension or a deleted account.
  const userId = req.user?.id;
  const roleAtConnect = req.user?.role;
  const token = bearerToken(req);
  const heartbeat = setInterval(() => {
    void (async () => {
      if (closed) return;
      const current = userId
        ? await prisma.user.findUnique({ where: { id: userId } }).catch(() => undefined)
        : null;
      if (closed) return;
      if (current === undefined) {
        // Database hiccup: keep the stream, check again on the next beat
        res.write(': keep-alive\n\n');
        return;
      }
      const reason = !current
        ? 'account_deleted'
        : current.status !== 'Active'
          ? 'account_suspended'
          : current.role !== roleAtConnect
            ? 'role_changed'
            : token && (await isSessionIdle(token))
              ? 'idle_timeout'
              : null;
      if (reason) {
        // The browser reconnects through requireAuth, which re-applies the right role
        // (or answers 401 / 403 for a deleted / suspended account)
        send({ type: 'session', at: nowTimestamp(), reason });
        close();
        return;
      }
      res.write(': keep-alive\n\n');
    })();
  }, Number(process.env.SSE_HEARTBEAT_MS) || 25000);

  req.on('close', close);
};
