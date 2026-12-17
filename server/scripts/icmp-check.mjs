/**
 * End-to-end check of device status = ICMP + SNMP (one echo per device per poll cycle),
 * GET /api/devices/:id/status, and what a Viewer may see (ทก. 2.3.5.1.1, 2.3.6.2.3,
 * 2.3.11.1.1, 2.4.6). Node only, no Python needed.
 *
 * Self-contained: it does NOT touch the dev server on :4000, the real database or the
 * fake switches on udp/11611-11612. It creates its own throw-away world:
 *   - database    throw-away MongoDB replica set (db push + seed, deleted at the end)
 *   - API server  http://localhost:4001       (POLLER_ENABLED=false, cycles run on demand)
 *   - fake switch udp/11621 (always up) and udp/11622 (started mid-test for "recovery")
 *
 * The API server is started with a small preload shim around child_process.execFile:
 *   - every `ping` the collector runs is appended to a log, so the script can count
 *     ICMP echoes per device per cycle (the real ping still runs)
 *   - an IP listed in the "drop" file gets a fake "Request timed out." instead of a real
 *     ping. Used ONLY for the icmp_blocked case, because blocking ICMP on 127.0.0.x
 *     needs a firewall rule (Administrator). Everything else uses the real OS ping.
 * No file under server/src is modified.
 *
 * Run (from server/):
 *   node scripts/icmp-check.mjs            # everything, then clean up
 *   KEEP=1 node scripts/icmp-check.mjs     # leave :4001 + fake switches + DB running
 *                                          # (for ui-check as Viewer); Ctrl+C cleans up
 *
 * Accounts in the test DB: admin@netmonitor.internal / admin123,
 *   icmp-engineer@netmonitor.internal / EngineerTest-2026,
 *   icmp-viewer@netmonitor.internal / ViewerTest-2026
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestMongo } from './lib/test-mongo.mjs';
import net from 'node:net';
import dgram from 'node:dgram';
import snmp from 'net-snmp';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = Number(process.env.ICMP_API_PORT || 4001);
const BASE = `http://localhost:${API_PORT}/api`;
const FAKE_OK = 11621;
const FAKE_LATE = 11622;
let mongo = null; // started in setup
const KEEP = process.env.KEEP === '1';

const work = mkdtempSync(path.join(tmpdir(), 'icmp-check-'));
const PING_LOG = path.join(work, 'ping.log');
const DROP_FILE = path.join(work, 'drop.txt');
const SHIM = path.join(work, 'ping-shim.cjs');
writeFileSync(PING_LOG, '');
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
    '    const dropped = drop.includes(ip);',
    `    fs.appendFileSync(${JSON.stringify(PING_LOG)}, JSON.stringify({ at: Date.now(), ip, args, dropped }) + '\\n');`,
    '    if (dropped) {',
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
const fmt = extra => (extra === undefined ? '' : `  -> ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`);
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${fmt(extra)}`);
  results[cond ? 'pass' : 'fail']++;
  if (!cond) process.exitCode = 1;
};
const info = (label, extra) => console.log(`INFO  ${label}${fmt(extra)}`);
const wait = ms => new Promise(r => setTimeout(r, ms));

const call = async (method, p, { token, body } = {}) => {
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

const start = (label, args, env = {}) => {
  const child = spawn(process.execPath, args, { cwd: SERVER_DIR, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.output = '';
  child.stdout.on('data', d => (child.output += d));
  child.stderr.on('data', d => (child.output += d));
  child.label = label;
  children.push(child);
  return child;
};

let cleaned = false;
let scriptError = false;
const cleanup = async () => {
  if (cleaned) return;
  cleaned = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  await wait(1500);
  if (mongo) await mongo.stop().catch(e => console.log(`WARN  could not stop the test MongoDB: ${e.message}`));
  try { rmSync(work, { recursive: true, force: true }); } catch {}
};
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

const pingLines = () => readFileSync(PING_LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const pingsSince = mark => pingLines().slice(mark);
const countBy = xs => xs.reduce((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});
// Wait until a fake switch answers sysName (it needs a moment to build its MIB)
const snmpReady = async (port, tries = 40) => {
  for (let i = 0; i < tries; i++) {
    const answered = await new Promise(resolve => {
      const s = snmp.createSession('127.0.0.1', 'public', { port, timeout: 500, retries: 0 });
      s.get(['1.3.6.1.2.1.1.5.0'], err => { s.close(); resolve(!err); });
    });
    if (answered) return true;
    await wait(250);
  }
  return false;
};
const keysOf = o => (o && typeof o === 'object' ? Object.keys(o).sort().join(',') : String(o));

// Deep scan for keys a Viewer must not receive. Allowed by the spec: overThreshold with
// boolean cpu/ram, and the snmp:{ok,rttMs} block of /status (pass allow=['snmp']).
const FORBIDDEN = /^(cpu|ram|temp|trafficInMbps|trafficOutMbps|mac|lastError|pingMs|snmp.*)$/;
const forbiddenPaths = (value, at = '$', out = [], allow = []) => {
  if (Array.isArray(value)) {
    value.forEach((v, i) => forbiddenPaths(v, `${at}[${i}]`, out, allow));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'overThreshold' && v && typeof v === 'object' && Object.values(v).every(x => typeof x === 'boolean')) continue;
      if (allow.includes(k)) continue;
      if (FORBIDDEN.test(k)) out.push(`${at}.${k}`);
      forbiddenPaths(v, `${at}.${k}`, out, allow);
    }
  }
  return out;
};

// ---------------------------------------------------------------- setup
try {
  for (const [p, udp] of [[API_PORT, false], [FAKE_OK, true], [FAKE_LATE, true]]) {
    if (!(await portFree(p, udp))) throw new Error(`${udp ? 'udp' : 'tcp'}/${p} is already in use; stop whatever uses it or pick another port`);
  }
  mongo = await startTestMongo('netmonitor_icmp_test');

  const dbEnv = { DATABASE_URL: mongo.url, SEED_ADMIN_PASSWORD: 'admin123', SEED_DEVICE_IP: '' };
  // --skip-generate: the Prisma client DLL is locked while the dev server on :4000 runs
  await runNode([path.join('node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--skip-generate', '--accept-data-loss'], dbEnv);
  await runNode([path.join('node_modules', 'tsx', 'dist', 'cli.mjs'), path.join('prisma', 'seed.ts')], dbEnv);

  const fake = start('fake-switch:11621', ['scripts/fake-switch.mjs', String(FAKE_OK), 'public', '--name', 'ICMP-Fake-OK']);
  const server = start('api:4001', ['--require', SHIM, '--import', 'tsx', 'src/index.ts'], {
    ...dbEnv,
    PORT: String(API_PORT),
    POLLER_ENABLED: 'false',
    // udp/514 belongs to the dev server on :4000; the test instance does not need it
    SYSLOG_ENABLED: 'false',
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`${BASE}/health`)).ok; } catch {}
    if (!up) await wait(500);
  }
  if (!up) throw new Error(`API on :${API_PORT} did not start:\n${server.output}`);
  await wait(500);
  if (fake.exitCode !== null || !(await snmpReady(FAKE_OK))) throw new Error(`fake switch on udp/${FAKE_OK} not answering:\n${fake.output}`);

  // ---------------------------------------------------------------- accounts
  const login = async (identifier, password) => (await call('POST', '/auth/login', { body: { identifier, password } })).json?.token;
  const admin = await login('admin@netmonitor.internal', 'admin123');
  ok(Boolean(admin), 'admin login (test DB)');
  for (const [name, email, password, role] of [
    ['ICMP Engineer', 'icmp-engineer@netmonitor.internal', 'EngineerTest-2026', 'Engineer'],
    ['ICMP Viewer', 'icmp-viewer@netmonitor.internal', 'ViewerTest-2026', 'Viewer'],
  ]) {
    const r = await call('POST', '/users', { token: admin, body: { name, email, password, role } });
    ok(r.status === 201 || r.status === 200, `create ${role} account through the Admin API`, r.status < 300 ? undefined : r.json);
  }
  const engineer = await login('icmp-engineer@netmonitor.internal', 'EngineerTest-2026');
  const viewer = await login('icmp-viewer@netmonitor.internal', 'ViewerTest-2026');
  ok(Boolean(engineer && viewer), 'engineer + viewer login');

  // Short timeouts keep each cycle quick; thresholds at 100 so "ok" is not masked by the
  // fake switch's deliberately high CPU (thresholds are not what this script tests)
  const st = await call('PATCH', '/settings', {
    token: admin,
    // internetTargets "": the Internet Down check (ทก. 2.3.11) pings 1.1.1.1/8.8.8.8 in the same
    // cycle; switch it off so the echo counts below see devices only
    body: { pingTimeoutMs: 2500, cpuThreshold: 100, ramThreshold: 100, internetTargets: '' },
  });
  ok(st.status === 200, 'settings: pingTimeoutMs 2500, cpu/ram threshold 100', st.status === 200 ? undefined : st.json);

  // ---------------------------------------------------------------- devices
  const status = async (id, token = admin) => (await call('GET', `/devices/${id}/status`, { token })).json;
  // Creating / editing a device starts a background single-device cycle. Wait until that
  // whole cycle is finished (it shows up as lastCycle), not just until lastPolledAt is
  // written, so the next full refresh does not join it (see the last check below).
  const waitCycleOf = async (id, beforeFinishedAt) => {
    for (let i = 0; i < 80; i++) {
      const last = (await call('GET', '/telemetry/status', { token: admin })).json.lastCycle;
      if (last && last.finishedAt !== beforeFinishedAt && last.devices.some(d => d.id === id)) break;
      await wait(250);
    }
    await wait(400);
  };
  const lastFinished = async () => (await call('GET', '/telemetry/status', { token: admin })).json.lastCycle?.finishedAt ?? null;
  const create = async (name, ip, snmpPort) => {
    const before = await lastFinished();
    const r = await call('POST', '/devices', { token: admin, body: { name, ip, type: 'Core Switch', snmpPort, snmpCommunity: 'public' } });
    ok(r.status === 201, `create device ${name} (${ip}:${snmpPort})`, r.status === 201 ? undefined : r.json);
    await waitCycleOf(r.json.id, before);
    return r.json.id;
  };
  const edit = async (id, body) => {
    const before = await lastFinished();
    const r = await call('PATCH', `/devices/${id}`, { token: admin, body });
    await waitCycleOf(id, before);
    return r;
  };

  writeFileSync(DROP_FILE, '127.0.0.5\n');
  const okId = await create('icmp-ok', '127.0.0.1', FAKE_OK); //            ping yes, SNMP yes
  const silentId = await create('icmp-silent', '127.0.0.3', FAKE_LATE); //  ping yes, SNMP no (nothing on udp/11622 yet)
  const deadId = await create('icmp-dead', '192.0.2.10', 161); //           TEST-NET-1: ping no, SNMP no
  const blockedId = await create('icmp-blocked', '127.0.0.5', FAKE_OK); //  ping dropped by the shim, SNMP yes
  const ipOf = { [okId]: '127.0.0.1', [silentId]: '127.0.0.3', [deadId]: '192.0.2.10', [blockedId]: '127.0.0.5' };

  const alertsOpen = async () =>
    (await call('GET', '/alerts', { token: admin })).json.filter(a => a.status !== 'resolved' && a.deviceName.startsWith('icmp-'));
  const alertKey = a => `${a.deviceName}|${a.category}|${a.severity}`;

  const refresh = async (token = admin) => {
    const mark = pingLines().length;
    const r = await call('POST', '/telemetry/refresh', { token });
    await wait(200);
    return { r, pings: pingsSince(mark) };
  };

  // ---------------------------------------------------------------- cycle 1: the four combinations
  console.log('\n--- Cycle 1: four ping/SNMP combinations, devices never seen before');
  const c1 = await refresh();
  ok(c1.r.status === 200 && c1.r.json.polled === 4, 'refresh polls 4 devices', { status: c1.r.status, polled: c1.r.json.polled, ms: c1.r.json.durationMs });
  const pc1 = countBy(c1.pings.map(p => p.ip));
  ok(Object.values(ipOf).every(ip => pc1[ip] === 1) && c1.pings.length === 4, 'exactly 1 ICMP echo per device in the cycle', pc1);
  ok(
    c1.pings.length > 0 && c1.pings.every(p => (p.args.includes('-n') ? p.args[p.args.indexOf('-n') + 1] === '1' : p.args[p.args.indexOf('-c') + 1] === '1')),
    'ping is called with count 1 (-n 1 / -c 1)',
    c1.pings[0]?.args
  );

  const sOk = await status(okId);
  ok(sOk.status === 'online' && sOk.statusReason === 'ok', 'ping yes + SNMP yes -> online / ok', { status: sOk.status, reason: sOk.statusReason });
  ok(sOk.icmp.alive === true && sOk.icmp.rttMs > 0, 'icmp.alive true, rttMs > 0', sOk.icmp);
  ok(sOk.snmp.ok === true && sOk.snmp.rttMs > 0, 'snmp.ok true, rttMs > 0', sOk.snmp);
  const dOk = (await call('GET', `/devices/${okId}`, { token: admin })).json;
  ok(dOk.pingMs > 0, 'device.pingMs > 0 (ICMP RTT)', dOk.pingMs);

  const sSilent = await status(silentId);
  ok(sSilent.status === 'warning' && sSilent.statusReason === 'snmp_silent', 'ping yes + SNMP no -> warning / snmp_silent', { status: sSilent.status, reason: sSilent.statusReason });
  ok(sSilent.icmp.alive === true && sSilent.snmp.ok === false && sSilent.snmp.rttMs === null, 'icmp alive, snmp.ok false, snmp.rttMs null', { icmp: sSilent.icmp, snmp: sSilent.snmp });
  ok(sSilent.lastSeen === 'Never', 'lastSeen still Never', sSilent.lastSeen);

  const sDead = await status(deadId);
  ok(sDead.status === 'offline' && sDead.statusReason === 'icmp_timeout', 'ping no + SNMP no -> offline / icmp_timeout', { status: sDead.status, reason: sDead.statusReason });
  ok(sDead.icmp.alive === false && sDead.icmp.rttMs === null && sDead.snmp.ok === false, 'icmp.alive false, rttMs null, snmp.ok false', { icmp: sDead.icmp, snmp: sDead.snmp });
  ok(typeof sDead.lastError === 'string' && /Ping failed/.test(sDead.lastError) && /SNMP failed/.test(sDead.lastError), 'lastError explains both failures (Admin)', sDead.lastError);

  const sBlocked = await status(blockedId);
  ok(['online', 'warning'].includes(sBlocked.status) && sBlocked.statusReason === 'icmp_blocked', 'ping no + SNMP yes -> online / icmp_blocked [ping dropped by the test shim]', { status: sBlocked.status, reason: sBlocked.statusReason });
  ok(sBlocked.icmp.alive === false && sBlocked.icmp.rttMs === null && sBlocked.snmp.ok === true, 'icmp.alive false, snmp.ok true', { icmp: sBlocked.icmp, snmp: sBlocked.snmp });

  let open = (await alertsOpen()).map(alertKey);
  ok(!open.some(k => k.startsWith('icmp-silent|SNMP Not Responding')), 'no SNMP Not Responding alert while lastSeen is Never', open);
  ok(!open.some(k => k.startsWith('icmp-dead|Device Unreachable')), 'no Device Unreachable alert for a device never reached', open);
  ok(!open.some(k => k.startsWith('icmp-blocked|')), 'no alert for icmp_blocked', open);

  // ---------------------------------------------------------------- /status shape per role
  console.log('\n--- GET /api/devices/:id/status per role');
  const expectKeys = 'icmp,id,ip,lastPolledAt,lastSeen,name,snmp,status,statusReason';
  const sAdm = await call('GET', `/devices/${silentId}/status`, { token: admin });
  const sEng = await call('GET', `/devices/${silentId}/status`, { token: engineer });
  const sView = await call('GET', `/devices/${silentId}/status`, { token: viewer });
  ok(sAdm.status === 200 && keysOf(sAdm.json) === `${expectKeys},lastError`.split(',').sort().join(','), 'Admin /status: documented fields + lastError', keysOf(sAdm.json));
  ok(sEng.status === 200 && 'lastError' in sEng.json, 'Engineer /status has lastError', keysOf(sEng.json));
  // restricted:true is accepted as an extra marker on the Viewer response
  const vKeys = Object.keys(sView.json).filter(k => k !== 'restricted').sort().join(',');
  ok(sView.status === 200 && vKeys === expectKeys && sView.json.restricted !== false, 'Viewer /status: documented fields, no lastError', keysOf(sView.json));
  const vStatusHits = forbiddenPaths(sView.json, '$', [], ['snmp']);
  ok(
    vStatusHits.length === 0 && 'ok' in (sView.json.snmp ?? {}) && 'alive' in (sView.json.icmp ?? {}) && Object.keys(sView.json.snmp).every(k => ['ok', 'rttMs'].includes(k)) && Object.keys(sView.json.icmp).every(k => ['alive', 'rttMs'].includes(k)),
    'Viewer /status: no forbidden keys; icmp has alive, snmp has ok (rttMs optional)',
    { hits: vStatusHits, body: sView.json }
  );
  const nf = await call('GET', '/devices/does-not-exist/status', { token: admin });
  const nfV = await call('GET', '/devices/does-not-exist/status', { token: viewer });
  ok(nf.status === 404 && nfV.status === 404, '/status of unknown id -> 404 (admin + viewer)', { admin: nf.status, viewer: nfV.status });
  const noAuth = await call('GET', `/devices/${okId}/status`);
  ok(noAuth.status === 401, '/status without token -> 401', noAuth.status);

  // ---------------------------------------------------------------- Viewer, every channel
  console.log('\n--- Viewer: every channel that carries device data');
  const vDevices = await call('GET', '/devices', { token: viewer });
  ok(vDevices.status === 200 && vDevices.json.length === 4, 'Viewer GET /devices 200', vDevices.status);
  ok(forbiddenPaths(vDevices.json).length === 0, 'Viewer GET /devices: no forbidden keys', forbiddenPaths(vDevices.json).slice(0, 8));
  ok(vDevices.json.every(d => d.restricted === true), 'Viewer GET /devices: restricted:true on every device');
  info('Viewer GET /devices keys of one device', keysOf(vDevices.json[0]));
  const vOk = vDevices.json.find(d => d.id === okId);
  ok(vOk?.overThreshold && typeof vOk.overThreshold.cpu === 'boolean' && typeof vOk.overThreshold.ram === 'boolean', 'Viewer: overThreshold {cpu,ram} booleans on a device SNMP answered', vOk?.overThreshold);
  const vSil = vDevices.json.find(d => d.id === silentId);
  ok(vSil?.overThreshold === undefined, 'Viewer: no overThreshold on an snmp_silent device (no data)', vSil?.overThreshold);
  const aDevices = await call('GET', '/devices', { token: admin });
  ok(aDevices.json.find(d => d.id === okId)?.cpu !== undefined && !aDevices.json[0].restricted, 'Admin GET /devices still gets the full record (cpu present, not restricted)');

  const vOne = await call('GET', `/devices/${okId}`, { token: viewer });
  ok(vOne.status === 200 && vOne.json.restricted === true && forbiddenPaths(vOne.json).length === 0, 'Viewer GET /devices/:id: restricted, no forbidden keys', forbiddenPaths(vOne.json));

  const vBoot = await call('GET', '/bootstrap', { token: viewer });
  const bootDevHits = forbiddenPaths(vBoot.json.devices, '$.devices');
  ok(vBoot.status === 200 && bootDevHits.length === 0 && vBoot.json.devices.every(d => d.restricted === true), 'Viewer /bootstrap devices: restricted, no forbidden keys', bootDevHits.slice(0, 8));
  const bootOther = { ...vBoot.json };
  delete bootOther.devices;
  info('Viewer /bootstrap forbidden-looking keys outside devices (review)', forbiddenPaths(bootOther).slice(0, 20));
  const emptyish = v => v === undefined || v === null || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
  const opKeys = ['portsByDevice', 'alerts', 'syslogs', 'backups'];
  ok(opKeys.every(k => emptyish(vBoot.json[k])), 'Viewer /bootstrap: no ports / alerts / syslogs / backups', Object.fromEntries(opKeys.map(k => [k, Array.isArray(vBoot.json[k]) ? vBoot.json[k].length : keysOf(vBoot.json[k])])));

  // Either answer leaks nothing: 403 (Viewer may not start a poll) or 200 with the
  // role-filtered summary. Which one is a product decision; both are accepted here.
  let mark = pingLines().length;
  const vPoll = await call('POST', `/devices/${okId}/poll`, { token: viewer });
  const vPollPings = pingsSince(mark);
  if (vPoll.status === 403) {
    ok(vPollPings.length === 0, 'Viewer POST /devices/:id/poll -> 403 and no ping sent', { status: vPoll.status, pings: vPollPings.length });
  } else {
    ok(vPoll.status === 200 && forbiddenPaths(vPoll.json).length === 0 && vPoll.json.device?.restricted === true, 'Viewer POST /devices/:id/poll: 200, summary + device without forbidden keys', { status: vPoll.status, hits: forbiddenPaths(vPoll.json) });
    ok(vPoll.json.summary?.devices?.every(d => keysOf(d) === 'id,ip,name,ok'), 'Viewer /poll summary devices = {id,name,ip,ok} only', vPoll.json.summary?.devices);
  }
  mark = pingLines().length;
  const ePoll = await call('POST', `/devices/${okId}/poll`, { token: engineer });
  const ePollPings = pingsSince(mark);
  ok(ePoll.status === 200 && ePollPings.length === 1 && ePollPings[0].ip === '127.0.0.1', 'Engineer single-device poll = 1 ICMP echo, to that device only', { status: ePoll.status, pings: ePollPings.map(p => p.ip) });

  const vRef = await refresh(viewer);
  if (vRef.r.status === 403) {
    ok(vRef.pings.length === 0, 'Viewer POST /telemetry/refresh -> 403 and no ping sent', { status: vRef.r.status, pings: vRef.pings.length });
  } else {
    ok(vRef.r.status === 200 && forbiddenPaths(vRef.r.json).length === 0 && vRef.r.json.devices.every(d => keysOf(d) === 'id,ip,name,ok'), 'Viewer POST /telemetry/refresh: 200, summary devices = {id,name,ip,ok}', vRef.r.json.devices?.[0]);
  }
  info('Viewer POST /devices/:id/poll and /telemetry/refresh HTTP status', { poll: vPoll.status, refresh: vRef.r.status });
  const vTs = await call('GET', '/telemetry/status', { token: viewer });
  ok(vTs.status === 200 && (vTs.json.lastCycle?.devices ?? []).every(d => keysOf(d) === 'id,ip,name,ok'), 'Viewer GET /telemetry/status: lastCycle.devices = {id,name,ip,ok}', vTs.json.lastCycle?.devices?.[0]);
  info('Viewer GET /telemetry/status top-level keys', keysOf(vTs.json));
  const vHistDev = await call('GET', `/telemetry/history?deviceId=${okId}`, { token: viewer });
  ok(vHistDev.status === 403, 'Viewer /telemetry/history?deviceId= -> 403', vHistDev.status);
  const eHistDev = await call('GET', `/telemetry/history?deviceId=${okId}`, { token: engineer });
  ok(eHistDev.status === 200, 'Engineer /telemetry/history?deviceId= -> 200', eHistDev.status);
  const vHist = await call('GET', '/telemetry/history', { token: viewer });
  ok(vHist.status === 200, 'Viewer network-wide /telemetry/history -> 200 (Dashboard graph)', vHist.status);
  for (const p of ['/alerts', '/syslogs', `/ports/${okId}`]) {
    const r = await call('GET', p, { token: viewer });
    ok(r.status === 403, `Viewer GET ${p} -> 403`, r.status);
  }

  // ---------------------------------------------------------------- transitions + SSE
  console.log('\n--- Cycle 2: devices that were seen before go silent / unreachable (SSE open)');
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({ datasources: { db: { url: mongo.url } } });
  const marked = await prisma.device.updateMany({
    where: { id: { in: [silentId, deadId] } },
    data: { status: 'online', statusReason: 'ok', lastSeen: '2026-12-06 08:00:00' },
  });
  ok(marked.count === 2, 'simulate "seen before" on icmp-silent + icmp-dead (direct write to the TEST DB)', marked.count);
  // Close this second connection right away so it cannot hold a SQLite lock later
  await prisma.$disconnect();

  const sse = [];
  const ctrl = new AbortController();
  const listen = (token, who) =>
    fetch(`${BASE}/stream?token=${token}`, { signal: ctrl.signal })
      .then(async res => {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            for (const line of frame.split('\n')) if (line.startsWith('data: ')) sse.push({ who, event: JSON.parse(line.slice(6)) });
          }
        }
      })
      .catch(() => undefined);
  listen(admin, 'admin');
  listen(viewer, 'viewer');
  await wait(700);

  const c2 = await refresh();
  const pc2 = countBy(c2.pings.map(p => p.ip));
  ok(Object.values(ipOf).every(ip => pc2[ip] === 1) && c2.pings.length === 4, 'cycle 2: 1 echo per device', pc2);
  open = (await alertsOpen()).map(alertKey);
  ok((await status(silentId)).statusReason === 'snmp_silent' && open.includes('icmp-silent|SNMP Not Responding|warning'), 'seen-before + ping yes / SNMP no -> Warning "SNMP Not Responding"', open);
  ok((await status(deadId)).status === 'offline' && open.includes('icmp-dead|Device Unreachable|critical'), 'seen-before + ping no / SNMP no -> Critical "Device Unreachable"', open);
  const thai = (await call('GET', '/alerts', { token: admin })).json.find(a => a.deviceName === 'icmp-silent' && a.category === 'SNMP Not Responding');
  ok(Boolean(thai?.categoryTh && thai?.messageTh), 'SNMP Not Responding alert has Thai category/message', { categoryTh: thai?.categoryTh, messageTh: thai?.messageTh?.slice(0, 60) });

  await wait(500);
  const aTypes = countBy(sse.filter(e => e.who === 'admin').map(e => e.event.type));
  const vTypes = countBy(sse.filter(e => e.who === 'viewer').map(e => e.event.type));
  ok((aTypes.alert ?? 0) > 0, 'SSE /api/stream: Admin receives alert events', aTypes);
  ok(!vTypes.alert && !vTypes.syslog, 'SSE /api/stream: Viewer receives no alert / syslog events', vTypes);
  const vSseHits = sse.filter(e => e.who === 'viewer').flatMap(e => forbiddenPaths(e.event));
  ok(vSseHits.length === 0 && (vTypes.telemetry ?? 0) > 0, 'SSE: Viewer still gets telemetry events, none carry forbidden keys', { types: vTypes, hits: vSseHits.slice(0, 5) });

  console.log('\n--- Cycle 3: nothing changed -> no duplicate alerts');
  const before3 = (await alertsOpen()).length;
  await refresh();
  const after3 = (await alertsOpen()).length;
  ok(after3 === before3, 'alerts only on the transition, not every cycle', { before: before3, after: after3 });

  // ---------------------------------------------------------------- recovery snmp_silent -> ok
  console.log('\n--- Recovery: start an agent on udp/11622 (icmp-silent comes back)');
  const late = start('fake-switch:11622', ['scripts/fake-switch.mjs', String(FAKE_LATE), 'public', '--name', 'ICMP-Fake-Late']);
  ok(late.exitCode === null && (await snmpReady(FAKE_LATE)), 'second fake switch answering on udp/11622');
  const cRec = await refresh();
  const sRec = await status(silentId);
  ok(sRec.status === 'online' && sRec.statusReason === 'ok' && sRec.snmp.ok === true, 'snmp_silent -> online / ok', { status: sRec.status, reason: sRec.statusReason, lastError: sRec.lastError, refresh: { http: cRec.r.status, polled: cRec.r.json.polled, devices: cRec.r.json.devices }, pings: cRec.pings.map(p => p.ip) });
  if (sRec.statusReason !== 'ok') {
    // Diagnostic: does the next cycle get it right?
    const retry = await refresh();
    const sRetry = await status(silentId);
    info('recovery retry on the next cycle', { status: sRetry.status, reason: sRetry.statusReason, error: retry.r.json.devices?.find(d => d.id === silentId)?.error?.slice(0, 200) });
  }
  const silentAlert = (await call('GET', '/alerts', { token: admin })).json.find(a => a.deviceName === 'icmp-silent' && a.category === 'SNMP Not Responding');
  ok(silentAlert?.status === 'resolved', 'recovery resolves "SNMP Not Responding"', silentAlert?.status);
  const logs = (await call('GET', '/syslogs', { token: admin })).json;
  ok((logs.items ?? logs).some(l => l.host === 'icmp-silent' && /DEVICE_RECOVERED/.test(l.tag)), 'Event Log has DEVICE_RECOVERED for icmp-silent');

  // ---------------------------------------------------------------- offline -> snmp_silent
  console.log('\n--- offline -> snmp_silent: icmp-dead now answers ping (127.0.0.4) but no SNMP (udp/11699)');
  await edit(deadId, { ip: '127.0.0.4', snmpPort: 11699 });
  ipOf[deadId] = '127.0.0.4';
  const sRe = await status(deadId);
  ok(sRe.status === 'warning' && sRe.statusReason === 'snmp_silent', 'offline -> warning / snmp_silent', { status: sRe.status, reason: sRe.statusReason });
  const deadAlerts = (await call('GET', '/alerts', { token: admin })).json.filter(a => a.deviceName === 'icmp-dead');
  ok(deadAlerts.find(a => a.category === 'Device Unreachable')?.status === 'resolved', 'Device Unreachable resolved once ping answers again', deadAlerts.map(a => [a.category, a.status]));
  ok(deadAlerts.some(a => a.category === 'SNMP Not Responding' && a.status !== 'resolved'), 'SNMP Not Responding opened (seen before, SNMP still silent)', deadAlerts.map(a => [a.category, a.status]));

  console.log('\n--- snmp_silent -> offline (ping stops too)');
  await edit(deadId, { ip: '192.0.2.10', snmpPort: 161 });
  ipOf[deadId] = '192.0.2.10';
  const sOff = await status(deadId);
  const deadAlerts2 = (await call('GET', '/alerts', { token: admin })).json.filter(a => a.deviceName === 'icmp-dead' && a.status !== 'resolved');
  ok(sOff.status === 'offline' && sOff.statusReason === 'icmp_timeout', 'snmp_silent -> offline / icmp_timeout', { status: sOff.status, reason: sOff.statusReason });
  // From snmp_silent, ping was the only sign of life: one lost echo is not enough,
  // Device Unreachable is raised only when the next cycle misses too (poller.ts pendingUnreachable)
  ok(!deadAlerts2.some(a => a.category === 'Device Unreachable'), 'first ping miss after snmp_silent: no Device Unreachable yet', deadAlerts2.map(a => [a.category, a.status]));
  const logs3 = (await call('GET', '/syslogs', { token: admin })).json;
  ok((logs3.items ?? logs3).some(l => l.host === 'icmp-dead' && /ICMP_MISS/.test(l.tag)), 'Event Log has ICMP_MISS for the first miss');
  const cMiss2 = await refresh();
  const deadAlerts3 = (await call('GET', '/alerts', { token: admin })).json.filter(a => a.deviceName === 'icmp-dead' && a.status !== 'resolved');
  ok(deadAlerts3.some(a => a.category === 'Device Unreachable' && a.severity === 'critical'), 'second consecutive miss -> Critical Device Unreachable', { alerts: deadAlerts3.map(a => [a.category, a.severity]), cycleResultForDevice: cMiss2.r.json.devices?.find(d => d.id === deadId)?.error?.split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 160) });
  ok(deadAlerts3.some(a => a.category === 'SNMP Not Responding'), 'SNMP Not Responding stays open while offline (no false "recovered")', deadAlerts3.map(a => [a.category, a.status]));
  await refresh();
  const deadAlerts4 = (await call('GET', '/alerts', { token: admin })).json.filter(a => a.deviceName === 'icmp-dead' && a.status !== 'resolved');
  ok(deadAlerts4.length === deadAlerts3.length, 'third miss: no duplicate alert', { before: deadAlerts3.length, after: deadAlerts4.length });

  // ---------------------------------------------------------------- icmp_blocked transition on a healthy device
  console.log('\n--- icmp_blocked on a healthy device (shim drops echo to 127.0.0.1)');
  const alertsBeforeBlock = (await alertsOpen()).filter(a => a.deviceName === 'icmp-ok').length;
  writeFileSync(DROP_FILE, '127.0.0.5\n127.0.0.1\n');
  const cBlk = await refresh();
  const sB = await status(okId);
  ok(sB.status === 'online' && sB.statusReason === 'icmp_blocked' && sB.icmp.alive === false, 'online/ok -> online/icmp_blocked', { status: sB.status, reason: sB.statusReason, icmp: sB.icmp, lastPolledAt: sB.lastPolledAt, refresh: { http: cBlk.r.status, polled: cBlk.r.json.polled }, pings: cBlk.pings });
  ok((await alertsOpen()).filter(a => a.deviceName === 'icmp-ok').length === alertsBeforeBlock, 'no alert raised for icmp_blocked');
  const logs2 = (await call('GET', '/syslogs', { token: admin })).json;
  ok((logs2.items ?? logs2).some(l => l.host === 'icmp-ok' && /STATUS_CHANGE/.test(l.tag) && /icmp_blocked/.test(l.message)), 'Event Log records the icmp_blocked status change');
  writeFileSync(DROP_FILE, '127.0.0.5\n');
  await refresh();
  ok((await status(okId)).statusReason === 'ok', 'icmp_blocked -> ok when echo comes back');

  // ---------------------------------------------------------------- concurrency: still 1 echo per device
  console.log('\n--- Two simultaneous refreshes share one cycle');
  mark = pingLines().length;
  await Promise.all([call('POST', '/telemetry/refresh', { token: admin }), call('POST', '/telemetry/refresh', { token: engineer })]);
  await wait(200);
  const pc = countBy(pingsSince(mark).map(p => p.ip));
  ok(Object.values(ipOf).every(ip => pc[ip] === 1) && Object.keys(pc).length === 4, 'two concurrent refreshes -> still 1 echo per device', pc);

  // ---------------------------------------------------------------- refresh during a single-device cycle
  console.log('\n--- Refresh pressed while a single-device poll is still running');
  // runPollCycle() returns any in-flight cycle, including a single-device one started by
  // POST/PATCH /devices or /devices/:id/poll. A full Refresh at that moment gets the
  // single-device summary and the other devices are not polled.
  mark = pingLines().length;
  const single = call('POST', `/devices/${deadId}/poll`, { token: admin }); // ~1.5 s (timeouts)
  await wait(150);
  const full = await call('POST', '/telemetry/refresh', { token: admin });
  await single;
  await wait(200);
  const pcRace = countBy(pingsSince(mark).map(p => p.ip));
  ok(full.json.polled === 4 && Object.values(ipOf).every(ip => pcRace[ip] >= 1), 'full Refresh during a single-device poll still polls every device', { polled: full.json.polled, pings: pcRace });

  // ---------------------------------------------------------------- first SNMP answer inside a full cycle
  console.log('\n--- Two new switches answer SNMP for the first time in the same full cycle');
  // pollEnabled:false on create = the background single-device poll skips them, so their
  // ports are first written during a full cycle alongside the other devices (what happens
  // on a fresh install with several devices, or when a silent device starts answering).
  const fresh = [];
  for (const [name, ip] of [['icmp-new-a', '127.0.0.6'], ['icmp-new-b', '127.0.0.7']]) {
    const r = await call('POST', '/devices', { token: admin, body: { name, ip, type: 'Edge Switch', snmpPort: FAKE_OK, snmpCommunity: 'public', pollEnabled: false } });
    fresh.push(r.json.id);
  }
  await wait(1000);
  for (const id of fresh) await call('PATCH', `/devices/${id}`, { token: admin, body: { pollEnabled: true } });
  const cNew = await refresh();
  const newStates = await Promise.all(fresh.map(id => status(id)));
  ok(
    newStates.every(s => s.snmp.ok === true && s.status !== 'offline'),
    'both new switches stored as reachable on their first full cycle',
    newStates.map((s, i) => ({ status: s.status, reason: s.statusReason, error: cNew.r.json.devices?.find(d => d.id === fresh[i])?.error?.split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 120) }))
  );

  const total = pingLines();
  info('total ping executions during the run (real + shim-dropped)', { total: total.length, dropped: total.filter(p => p.dropped).length });

  ctrl.abort();

  if (KEEP) {
    console.log(`\nKEEP=1: API ${BASE}, fake switches udp/${FAKE_OK} + udp/${FAKE_LATE}, DB ${mongo.url}. Ctrl+C to stop and clean up.`);
    console.log(`summary: ${results.pass} passed, ${results.fail} failed`);
    await new Promise(() => setInterval(() => {}, 1 << 30)); // keep the event loop alive until Ctrl+C
  }
} catch (error) {
  scriptError = true;
  ok(false, 'script error', error instanceof Error ? error.stack : String(error));
  for (const c of children) if (c.output) console.log(`--- ${c.label} output (tail)\n${c.output.slice(-2000)}`);
} finally {
  if (!KEEP || scriptError) {
    console.log(`\nsummary: ${results.pass} passed, ${results.fail} failed`);
    await cleanup();
  }
}
