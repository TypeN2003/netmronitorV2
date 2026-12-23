/**
 * End-to-end check of how LLDP/CDP neighbours become Topology links (ทก. 2.3.4.1, 2.3.4.3).
 *
 * Found on the faculty network on 2026-12-23: the Router and CoreSwitch9407 are joined by two
 * separate cables (Gi0/0/2 routed uplink, Gi0/0/3 VLAN 446 access) but the map drew one
 * "2 x 1 Gbps" EtherChannel, because every neighbour row to the same device was folded together.
 * Expected behaviour now (services/topology.ts, collector.ts readBundles):
 *   1. cables the device does NOT report as one Port-channel stay separate links
 *   2. ports that ARE members of one Port-channel (ifStackTable) become one link, members = N
 *   3. a link an older version wrongly folded together is split again by the next poll
 *   4. the result is stable: another poll adds nothing
 *   5. a second cable between two nodes can be drawn by hand when it has its own port names
 *
 * Self-contained like monitoring-path-check.mjs: its own throw-away MongoDB, API on :4004,
 * fake switches on udp/11641-11642, Syslog receiver off. Never touches :4000, a real device or
 * the lab. Both fake switches are SNMP read-only here (the collector only does GET/WALK).
 *
 * Run (from server/):  node scripts/topology-links-check.mjs
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import dgram from 'node:dgram';
import snmp from 'net-snmp';
import { PrismaClient } from '@prisma/client';
import { startTestMongo } from './lib/test-mongo.mjs';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = 4004;
const BASE = `http://localhost:${API_PORT}/api`;
const PORT_A = 11641;
const PORT_B = 11642;
const IP_A = '127.0.0.1';
const IP_B = '127.0.0.2';
let mongo = null;
let db = null;

// ---------------------------------------------------------------- helpers
const children = [];
const results = { pass: 0, fail: 0 };
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra === undefined ? '' : `  -> ${JSON.stringify(extra)}`}`);
  results[cond ? 'pass' : 'fail']++;
  if (!cond) process.exitCode = 1;
};
const wait = ms => new Promise(r => setTimeout(r, ms));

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

// Async on purpose: the test MongoDB is a child of this process (see CLAUDE.md, no spawnSync here)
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

const snmpReady = async (port, host = '127.0.0.1') => {
  for (let i = 0; i < 40; i++) {
    const answered = await new Promise(resolve => {
      const s = snmp.createSession(host, 'public', { port, timeout: 500, retries: 0 });
      s.get(['1.3.6.1.2.1.1.5.0'], err => { s.close(); resolve(!err); });
    });
    if (answered) return true;
    await wait(250);
  }
  return false;
};

const startSwitch = async (port, bind, name, neighbors, bundle) => {
  const child = start([
    'scripts/fake-switch.mjs', String(port), 'public',
    '--bind', bind, '--name', name, '--ports', '48', '--uplinks', '4',
    '--neighbors', neighbors, ...(bundle ? ['--bundle', bundle] : []),
  ]);
  if (!(await snmpReady(port, bind))) throw new Error(`fake switch udp/${port} not answering:\n${child.output}`);
  return child;
};

const cleanup = async () => {
  for (const c of children) if (c.exitCode === null) c.kill();
  await wait(1500);
  if (db) await db.$disconnect().catch(() => {});
  if (mongo) await mongo.stop().catch(e => console.log(`WARN  could not stop the test MongoDB: ${e.message}`));
};
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

const cycle = async () => {
  const r = await call('POST', '/telemetry/refresh');
  if (r.status !== 200) throw new Error(`refresh failed: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};
const topology = async () => (await call('GET', '/topology')).json;
/** Short form for readable assertions: "Gi1/0/1" */
const short = p => String(p ?? '').replace(/TenGigabitEthernet/g, 'Te').replace(/GigabitEthernet/g, 'Gi');

// ---------------------------------------------------------------- run
try {
  for (const [p, udp] of [[API_PORT, false], [PORT_A, true], [PORT_B, true]]) {
    if (!(await portFree(p, udp))) throw new Error(`${udp ? 'udp' : 'tcp'}/${p} is already in use`);
  }
  mongo = await startTestMongo('netmonitor_topology_links_test');

  const dbEnv = { DATABASE_URL: mongo.url, SEED_ADMIN_PASSWORD: 'admin123', SEED_DEVICE_IP: '' };
  await runNode([path.join('node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--skip-generate', '--accept-data-loss'], dbEnv);
  await runNode([path.join('node_modules', 'tsx', 'dist', 'cli.mjs'), path.join('prisma', 'seed.ts')], dbEnv);
  db = new PrismaClient({ datasourceUrl: mongo.url });

  // A and B face each other with four cables:
  //   Gi1/0/1 <-> Gi1/0/1     routed uplink                  (separate cable)
  //   Gi1/0/2 <-> Gi1/0/48    VLAN access cable              (separate cable)
  //   Te1/1/1,Te1/1/2 <-> Te1/1/1,Te1/1/2   Port-channel 1   (one EtherChannel, 2 cables)
  const GI = n => `GigabitEthernet1/0/${n}`;
  const TE = n => `TenGigabitEthernet1/1/${n}`;
  const toB = [`${GI(1)}=TL-Switch-B@${IP_B}:${GI(1)}`, `${GI(2)}=TL-Switch-B@${IP_B}:${GI(48)}`, `${TE(1)}=TL-Switch-B@${IP_B}:${TE(1)}`, `${TE(2)}=TL-Switch-B@${IP_B}:${TE(2)}`].join(';');
  const toA = [`${GI(1)}=TL-Switch-A@${IP_A}:${GI(1)}`, `${GI(48)}=TL-Switch-A@${IP_A}:${GI(2)}`, `${TE(1)}=TL-Switch-A@${IP_A}:${TE(1)}`, `${TE(2)}=TL-Switch-A@${IP_A}:${TE(2)}`].join(';');
  await startSwitch(PORT_A, IP_A, 'TL-Switch-A', toB, `Po1=${TE(1)}+${TE(2)}`);
  // B does not expose its Port-channel over SNMP: only A can say that Te1/1/1,2 are one bundle
  await startSwitch(PORT_B, IP_B, 'TL-Switch-B', toA, null);

  const server = start(['--import', 'tsx', 'src/index.ts'], {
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
    (await call('POST', '/devices', { name, ip, type: 'Edge Switch', snmpVersion: '2c', snmpPort: port, snmpCommunity: 'public' })).json;
  const devA = await create('TL-Switch-A', IP_A, PORT_A);
  const devB = await create('TL-Switch-B', IP_B, PORT_B);
  ok(Boolean(devA.id && devB.id), 'two switches registered');
  await wait(4000); // the background single-device polls started by POST /devices

  const nodes = (await topology()).nodes;
  const nodeA = nodes.find(n => n.deviceId === devA.id);
  const nodeB = nodes.find(n => n.deviceId === devB.id);
  ok(Boolean(nodeA && nodeB), 'both switches are on the map', nodes.map(n => n.label));

  // ---- start from a clean map, then plant the broken link an older version used to draw
  for (const link of (await topology()).links) await call('DELETE', `/topology/links/${link.id}`);
  const legacy = await db.topologyLink.create({
    data: {
      id: 'link-legacy-merged',
      source: nodeA.id,
      target: nodeB.id,
      sourcePort: `${GI(1)},${GI(2)}`,
      targetPort: `${GI(1)},${GI(48)}`,
      linkType: 'copper_1g',
      speed: '1 Gbps Cat6',
      status: 'up',
      discovered: true,
      members: 2,
    },
  });
  ok((await topology()).links.length === 1, '0. planted the old wrong link: two cables folded into one "x2" bundle');

  // ---- 1-3. one cycle
  await cycle();
  let links = (await topology()).links.filter(l => [l.source, l.target].includes(nodeA.id) && [l.source, l.target].includes(nodeB.id));
  const view = links.map(l => ({ id: l.id, from: short(l.sourcePort), to: short(l.targetPort), members: l.members }));
  ok(links.length === 3, '1. A and B are joined by three links: two separate cables + one Port-channel', view);

  const bundle = links.filter(l => (l.members ?? 1) === 2);
  ok(bundle.length === 1, '2. exactly one link is an EtherChannel (members = 2)', view);
  ok(
    bundle[0] && [bundle[0].sourcePort, bundle[0].targetPort].every(p => short(p) === 'Te1/1/1,Te1/1/2'),
    '2. the EtherChannel lists both Port-channel members on both ends',
    bundle[0] && [short(bundle[0].sourcePort), short(bundle[0].targetPort)]
  );

  const singles = links.filter(l => (l.members ?? 1) === 1);
  const pairs = singles.map(l => [short(l.sourcePort), short(l.targetPort)].sort().join(' <-> ')).sort();
  ok(
    singles.length === 2 && pairs.includes('Gi1/0/1 <-> Gi1/0/1') && pairs.includes('Gi1/0/2 <-> Gi1/0/48'),
    '1. the routed uplink and the VLAN access cable are separate single cables, each with its own ports',
    pairs
  );
  ok(links.some(l => l.id === legacy.id) && (links.find(l => l.id === legacy.id).members ?? 1) === 1, '3. the old folded link was split, not left at "x2"', view);

  // ---- 4. stable
  await cycle();
  links = (await topology()).links.filter(l => [l.source, l.target].includes(nodeA.id) && [l.source, l.target].includes(nodeB.id));
  ok(links.length === 3, '4. another poll adds no duplicate links', links.length);
  ok(links.filter(l => (l.members ?? 1) === 2).length === 1, '4. still exactly one EtherChannel');

  // ---- 5. by hand: a second cable needs its own ports; a blank duplicate is still refused
  const blank = await call('POST', '/topology/links', { source: nodeA.id, target: nodeB.id, linkType: 'copper_1g' });
  ok(blank.status === 409, '5. a cable between the same two nodes with no port names is refused (409)', blank.status);
  const same = await call('POST', '/topology/links', { source: nodeA.id, target: nodeB.id, linkType: 'copper_1g', sourcePort: GI(1), targetPort: GI(30) });
  ok(same.status === 409, '5. reusing a port that already has a cable is refused (409)', same.status);
  const extra = await call('POST', '/topology/links', { source: nodeA.id, target: nodeB.id, linkType: 'copper_1g', sourcePort: GI(30), targetPort: GI(30) });
  ok(extra.status === 201, '5. a further cable on new ports is accepted (201)', extra.status);

  // ---- 6. rename a device (ทก. 2.3.1.1): the map label follows, a taken name is refused, the log notes it
  const renamed = await call('PATCH', `/devices/${devA.id}`, { name: 'TL-Switch-A-renamed' });
  ok(renamed.status === 200 && renamed.json.name === 'TL-Switch-A-renamed', '6. a device can be renamed', renamed.status);
  ok((await topology()).nodes.find(n => n.id === nodeA.id)?.label === 'TL-Switch-A-renamed', '6. the topology node label follows the new name');
  const taken = await call('PATCH', `/devices/${devB.id}`, { name: 'TL-Switch-A-renamed' });
  ok(taken.status === 409, '6. a name that is already used is refused (409)', taken.status);

  const logs = (await call('GET', '/syslogs?limit=500')).json;
  ok(logs.some(l => l.tag === '%NETMON-5-LINK_DISCOVERED'), 'event log: %NETMON-5-LINK_DISCOVERED written');
  ok(logs.some(l => l.tag === '%NETMON-5-DEVICE_RENAMED'), 'event log: %NETMON-5-DEVICE_RENAMED written');
} catch (error) {
  console.log(`ERROR ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  await cleanup();
  console.log(`\n${results.pass} passed, ${results.fail} failed`);
}
