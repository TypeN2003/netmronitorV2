/**
 * End-to-end check of "NetMonitor lost every device at once" (ทก. 2.3.11.1.1-2, 2.3.11.3.2).
 *
 * Found on the real lab on 2026-12-09: the NetMonitor PC changed its IP, every device
 * failed ping + SNMP in the same cycle, and 7 Critical "Device Unreachable" alerts went out
 * for an outage that was on NetMonitor's side. Expected behaviour now (see poller.ts,
 * monitoringLost):
 *   1. all devices fail together  -> ONE "Monitoring Path Lost" alert, statuses still Offline,
 *                                    no per-device Unreachable, no AP Down
 *   2. still failing next cycle   -> still one alert, nothing new
 *   3. contact returns            -> that alert resolves; a device / AP that is STILL down
 *                                    gets its own alert then (a real outage is not lost)
 *   4. one device fails alone     -> its Unreachable alert fires right away, as before
 *
 * Self-contained like icmp-check.mjs: its own throw-away MongoDB, API on :4003,
 * fake switches on udp/11631-11632, Syslog receiver off. Never touches :4000 or the lab.
 * "Ping fails" is simulated with the same execFile shim as icmp-check (blocking ICMP on
 * 127.0.0.x would need an Administrator firewall rule); SNMP fails for real (switch killed).
 *
 * Run (from server/):  node scripts/monitoring-path-check.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestMongo } from './lib/test-mongo.mjs';
import net from 'node:net';
import dgram from 'node:dgram';
import snmp from 'net-snmp';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 4003;
const BASE = `http://localhost:${API_PORT}/api`;
const PORT_A = 11631;
const PORT_B = 11632;
const IP_A = '127.0.0.1';
const IP_B = '127.0.0.2';
const IP_AP = '127.0.0.3';
let mongo = null; // started in setup

const work = mkdtempSync(path.join(tmpdir(), 'monitoring-check-'));
const DROP_FILE = path.join(work, 'drop.txt');
const SHIM = path.join(work, 'ping-shim.cjs');
writeFileSync(DROP_FILE, '');
writeFileSync(
  SHIM,
  [
    "const cp = require('child_process');",
    "const fs = require('fs');",
    'const orig = cp.execFile;',
    'cp.execFile = function (file, args, options, cb) {',
    "  if (file === 'ping' && Array.isArray(args)) {",
    '    const ip = args[args.length - 1];',
    '    let drop = [];',
    `    try { drop = fs.readFileSync(${JSON.stringify(DROP_FILE)}, 'utf8').split(/\\s+/).filter(Boolean); } catch {}`,
    '    if (drop.includes(ip)) {',
    "      const done = typeof options === 'function' ? options : cb;",
    "      setTimeout(() => done(Object.assign(new Error('Command failed: ping'), { code: 1 }), 'Request timed out.\\r\\n', ''), 50);",
    '      return { pid: 0, kill() {} };',
    '    }',
    '  }',
    '  return orig.apply(this, arguments);',
    '};',
    "require('module').syncBuiltinESMExports();",
    '',
  ].join('\n')
);

// ---------------------------------------------------------------- helpers
const children = [];
const results = { pass: 0, fail: 0 };
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra === undefined ? '' : `  -> ${JSON.stringify(extra)}`}`);
  results[cond ? 'pass' : 'fail']++;
  if (!cond) process.exitCode = 1;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const drop = (...ips) => writeFileSync(DROP_FILE, ips.join('\n'));

let token = null;
const call = async (method, p, body) => {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
};

const portFree = (port, udp) =>
  new Promise(resolve => {
    if (udp) {
      const s = dgram.createSocket('udp4');
      s.once('error', () => resolve(false));
      s.bind(port, () => s.close(() => resolve(true)));
      return;
    }
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });

// Async on purpose: the test MongoDB is a child of this process, and a spawnSync here
// would stop this process reading mongod's log pipe, so mongod blocks and db push waits forever
const runNode = (args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: SERVER_DIR, env: { ...process.env, ...env } });
    let out = '';
    child.stdout.on('data', d => (out += d));
    child.stderr.on('data', d => (out += d));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(out) : reject(new Error(`node ${args.join(' ')} failed:\n${out}`))));
  });

const start = (args, env = {}) => {
  const child = spawn(process.execPath, args, { cwd: SERVER_DIR, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = '';
  child.stdout.on('data', d => (child.output += d));
  child.stderr.on('data', d => (child.output += d));
  children.push(child);
  return child;
};

const snmpReady = async port => {
  for (let i = 0; i < 40; i++) {
    const answered = await new Promise(resolve => {
      const s = snmp.createSession('127.0.0.1', 'public', { port, timeout: 500, retries: 0 });
      s.get(['1.3.6.1.2.1.1.5.0'], err => { s.close(); resolve(!err); });
    });
    if (answered) return true;
    await wait(250);
  }
  return false;
};

const startSwitch = async (port, name) => {
  const child = start(['scripts/fake-switch.mjs', String(port), 'public', '--name', name]);
  if (!(await snmpReady(port))) throw new Error(`fake switch udp/${port} not answering:\n${child.output}`);
  return child;
};
const stopSwitch = async child => {
  child.kill();
  await wait(800);
};

const cleanup = async () => {
  for (const c of children) if (c.exitCode === null) c.kill();
  await wait(1500);
  if (mongo) await mongo.stop().catch(e => console.log(`WARN  could not stop the test MongoDB: ${e.message}`));
  try { rmSync(work, { recursive: true, force: true }); } catch {}
};
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

const cycle = async () => {
  const r = await call('POST', '/telemetry/refresh');
  if (r.status !== 200) throw new Error(`refresh failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};
const openAlerts = async () => (await call('GET', '/alerts')).json.filter(a => a.status !== 'resolved');
const allAlerts = async () => (await call('GET', '/alerts')).json;
const byCategory = (alerts, category) => alerts.filter(a => a.category === category);
const deviceStatus = async id => (await call('GET', `/devices/${id}/status`)).json;

// ---------------------------------------------------------------- run
try {
  for (const [p, udp] of [[API_PORT, false], [PORT_A, true], [PORT_B, true]]) {
    if (!(await portFree(p, udp))) throw new Error(`${udp ? 'udp' : 'tcp'}/${p} is already in use`);
  }
  mongo = await startTestMongo('netmonitor_monitoring_test');

  const dbEnv = { DATABASE_URL: mongo.url, SEED_ADMIN_PASSWORD: 'admin123', SEED_DEVICE_IP: '' };
  await runNode([path.join('node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--skip-generate', '--accept-data-loss'], dbEnv);
  await runNode([path.join('node_modules', 'tsx', 'dist', 'cli.mjs'), path.join('prisma', 'seed.ts')], dbEnv);

  let switchA = await startSwitch(PORT_A, 'MP-Fake-A');
  let switchB = await startSwitch(PORT_B, 'MP-Fake-B');
  const server = start(['--require', SHIM, '--import', 'tsx', 'src/index.ts'], {
    ...dbEnv,
    PORT: String(API_PORT),
    POLLER_ENABLED: 'false',
    SYSLOG_ENABLED: 'false',
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`${BASE}/health`)).ok; } catch {}
    if (!up) await wait(500);
  }
  if (!up) throw new Error(`API on :${API_PORT} did not start:\n${server.output}`);

  token = (await call('POST', '/auth/login', { identifier: 'admin@netmonitor.internal', password: 'admin123' })).json.token;
  ok(Boolean(token), 'admin login (test DB)');
  await call('PATCH', '/settings', { pingTimeoutMs: 1500, cpuThreshold: 100, ramThreshold: 100 });

  const create = async (name, ip, port) =>
    (await call('POST', '/devices', { name, ip, type: 'Edge Switch', snmpVersion: '2c', snmpPort: port, snmpCommunity: 'public', topology: { addNode: false } })).json;
  const devA = await create('MP-Switch-A', IP_A, PORT_A);
  const devB = await create('MP-Switch-B', IP_B, PORT_B);
  const ap = (await call('POST', '/wireless/access-points', { name: 'MP-AP', ip: IP_AP })).json;
  ok(Boolean(devA.id && devB.id && ap.id), 'two devices and one AP created');
  await wait(3000); // the background single-device polls started by POST /devices

  // ---- baseline
  await cycle();
  const baseA = await deviceStatus(devA.id);
  const baseB = await deviceStatus(devB.id);
  ok(baseA.status !== 'offline' && baseB.status !== 'offline', 'baseline: both devices reachable', [baseA.status, baseB.status]);

  // ---- 1. NetMonitor loses everything: both switches dead, every ping dropped
  await stopSwitch(switchA);
  await stopSwitch(switchB);
  drop(IP_A, IP_B, IP_AP);
  await cycle();
  let open = await openAlerts();
  ok(byCategory(open, 'Monitoring Path Lost').length === 1, '1. one "Monitoring Path Lost" alert', open.map(a => a.category));
  ok(byCategory(open, 'Device Unreachable').length === 0, '1. no per-device "Device Unreachable"');
  ok(byCategory(open, 'Access Point Down').length === 0, '1. no "Access Point Down"');
  const lostA = await deviceStatus(devA.id);
  ok(lostA.status === 'offline' && lostA.statusReason === 'icmp_timeout', '1. device status still stored truthfully as offline', [lostA.status, lostA.statusReason]);
  const mp = byCategory(open, 'Monitoring Path Lost')[0];
  ok(mp?.severity === 'critical' && Boolean(mp?.messageTh), '1. the single alert is Critical and has Thai text');

  // ---- 2. still lost
  await cycle();
  open = await openAlerts();
  ok(byCategory(open, 'Monitoring Path Lost').length === 1 && byCategory(open, 'Device Unreachable').length === 0, '2. second lost cycle: still one alert, nothing new');

  // ---- 3. contact returns, but switch B (and the AP) are really down
  switchA = await startSwitch(PORT_A, 'MP-Fake-A');
  drop(IP_B, IP_AP);
  await cycle();
  open = await openAlerts();
  const all = await allAlerts();
  ok(byCategory(open, 'Monitoring Path Lost').length === 0, '3. "Monitoring Path Lost" resolved when a device answers again');
  ok(byCategory(all, 'Monitoring Path Lost').some(a => a.status === 'resolved'), '3. resolved alert kept in history');
  const unreachable = byCategory(open, 'Device Unreachable');
  ok(unreachable.length === 1 && unreachable[0].deviceName === 'MP-Switch-B', '3. the device still down gets its own Unreachable alert', unreachable.map(a => a.deviceName));
  ok(byCategory(open, 'Access Point Down').length === 1, '3. the AP still down gets its own AP Down alert');
  ok((await deviceStatus(devA.id)).status !== 'offline', '3. device that came back is online');

  // ---- 4. normal behaviour unchanged: one device failing alone alerts at once
  switchB = await startSwitch(PORT_B, 'MP-Fake-B');
  drop();
  await cycle();
  open = await openAlerts();
  ok(byCategory(open, 'Device Unreachable').length === 0 && byCategory(open, 'Access Point Down').length === 0, '4. everything back: per-device alerts resolved');
  await stopSwitch(switchB);
  drop(IP_B);
  await cycle();
  open = await openAlerts();
  ok(
    byCategory(open, 'Device Unreachable').some(a => a.deviceName === 'MP-Switch-B') && byCategory(open, 'Monitoring Path Lost').length === 0,
    '4. one device down while the other answers: immediate Unreachable, no Monitoring Path Lost'
  );

  // ---- event log
  const logs = (await call('GET', '/syslogs?limit=500')).json;
  ok(logs.some(l => l.tag === '%NETMON-2-MONITORING_LOST'), 'event log: %NETMON-2-MONITORING_LOST written');
  ok(logs.some(l => l.tag === '%NETMON-5-MONITORING_RESTORED'), 'event log: %NETMON-5-MONITORING_RESTORED written');
  ok(!logs.some(l => l.tag === '%LINK-3-UPDOWN'), 'event log: poller no longer writes the device tag %LINK-3-UPDOWN');
} catch (error) {
  console.log(`ERROR ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await cleanup();
  console.log(`\n${results.pass} passed, ${results.fail} failed`);
}
