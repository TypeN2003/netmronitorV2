/**
 * End-to-end check of the features added for the revised ทก.01: thresholds, temperature,
 * port / AP Down + Recovery alerts, LLDP port numbers on Topology, VLAN SET, config
 * templates, floor plans and the event log. Node only, no Python needed.
 *
 * Needs a FRESH database (it registers 127.0.0.1 and 127.0.0.2) and two fake switches:
 *   node scripts/fake-switch.mjs 11611 public --temp 78
 *   node scripts/fake-switch.mjs 11612 public --name Lab-Dist-SW-01 --peer Lab-Core-SW-01
 *   npm run dev
 *   node scripts/scope-check.mjs
 */
const BASE = process.env.API || 'http://localhost:4000/api';
let token = '';
const call = async (method, path, body) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
};
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra !== undefined ? `  -> ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
  if (!cond) process.exitCode = 1;
};

const login = await call('POST', '/auth/login', { identifier: 'admin@netmonitor.internal', password: 'admin123' });
token = login.json.token;
ok(Boolean(token), 'admin login');

const bad = await call('POST', '/auth/login', { identifier: 'admin@netmonitor.internal', password: 'nope' });
ok(bad.status === 401, 'bad password rejected');

// thresholds
const s = await call('GET', '/settings');
ok(s.json.cpuThreshold === 85 && s.json.tempThreshold === 70 && s.json.notifyAdminLogin === true, 'threshold defaults', {
  cpu: s.json.cpuThreshold, temp: s.json.tempThreshold, port: s.json.portUtilThreshold,
});
const patched = await call('PATCH', '/settings', { tempThreshold: 60, portUtilThreshold: 10 });
ok(patched.json.tempThreshold === 60, 'save thresholds');

// devices: the core first, then the distribution switch under it
const mk = (name, ip, port, type, parent) =>
  call('POST', '/devices', {
    name, ip, type, snmpPort: port, snmpCommunity: 'public', snmpWriteCommunity: 'public',
    topology: { parentNodeId: parent ?? null, linkType: 'fiber_10g' },
  });
const core = await mk('Lab-Core-SW-01', '127.0.0.1', 11611, 'Core Switch');
ok(core.status === 201, 'create core', core.json?.error);
const topo0 = await call('GET', '/topology');
const coreNode = topo0.json.nodes.find(n => n.deviceId === core.json.id);
const dist = await mk('Lab-Dist-SW-01', '127.0.0.2', 11612, 'Distribution Switch', coreNode?.id);
ok(dist.status === 201, 'create dist', dist.json?.error);

// two cycles so traffic deltas exist
await call('POST', '/telemetry/refresh');
await new Promise(r => setTimeout(r, 2500));
await call('POST', '/telemetry/refresh');

const devices = (await call('GET', '/devices')).json;
const c = devices.find(d => d.name === 'Lab-Core-SW-01');
const d = devices.find(d => d.name === 'Lab-Dist-SW-01');
ok(c?.status !== 'offline' && d?.status !== 'offline', 'both devices reachable', { core: c?.status, dist: d?.status, err: c?.lastError });
ok(c?.temp === 78, 'core temperature read', c?.temp);

const alerts = (await call('GET', '/alerts')).json;
const list = Array.isArray(alerts) ? alerts : alerts.alerts ?? alerts.items ?? [];
const cats = list.filter(a => a.status !== 'resolved').map(a => `${a.deviceName}|${a.category}|${a.subject ?? ''}`);
ok(cats.some(x => x.startsWith('Lab-Core-SW-01|High Temperature')), 'temperature alert raised', cats);
ok(cats.some(x => x.includes('|High Traffic|')), 'port traffic alert raised');

const topo = (await call('GET', '/topology')).json;
const link = topo.links.find(l => [l.source, l.target].includes(coreNode.id));
ok(link?.sourcePort === 'TenGigabitEthernet1/1/1' && link?.targetPort === 'TenGigabitEthernet1/1/1', 'link has LLDP port names', link);

const ports = (await call('GET', `/ports/${c.id}`)).json;
// The fake is a C9200L-24T-4X: the connected uplink is Te1/1/1
const uplink = ports.find(p => p.name === 'TenGigabitEthernet1/1/1');
ok(uplink?.neighborName === 'Lab-Dist-SW-01', 'uplink Te1/1/1 neighbour from LLDP', { n: uplink?.neighborName, p: uplink?.neighborPort, cd: uplink?.connectedDevice });

// VLAN SET on port 3: move it to whichever of 13 / 20 it is not on now
const target = ports.find(p => p.id === 3)?.vlan === 20 ? 13 : 20;
const vlanSet = await call('POST', `/ports/${c.id}/3/vlan`, { vlan: target });
ok(vlanSet.status === 200 && vlanSet.json.vlan === target, 'assign VLAN over SNMP SET', vlanSet.json?.error ?? vlanSet.json?.vlan);
const unknownVlan = await call('POST', `/ports/${c.id}/3/vlan`, { vlan: 999 });
ok(unknownVlan.status === 400, 'unknown VLAN rejected');
await new Promise(r => setTimeout(r, 1500));
await call('POST', '/telemetry/refresh');
const portsAfter = (await call('GET', `/ports/${c.id}`)).json;
ok(portsAfter.find(p => p.id === 3)?.vlan === target, 'switch reports the new VLAN after re-poll', portsAfter.find(p => p.id === 3)?.vlan);

const mon = await call('PATCH', `/ports/${c.id}/2/monitored`, { monitored: true });
ok(mon.json?.monitored === true, 'mark port monitored');

// templates
const tpls = await call('GET', '/templates');
ok(tpls.json.length === 4, 'built-in templates seeded', tpls.json.length);
const newTpl = await call('POST', '/templates', { name: 'Test access switch', content: 'hostname X\n!\nend', format: 'cisco_ios' });
ok(newTpl.status === 201, 'create template');
ok((await call('DELETE', `/templates/${newTpl.json.id}`)).status === 200, 'delete template');

// floors + APs (fake switch 1 doubles as an AP: it answers sysUpTime)
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const floor = await call('POST', '/wireless/floors', { building: 'อาคาร A', name: 'ชั้น 1', imageData: png });
ok(floor.status === 201 && floor.json.hasImage, 'create floor with plan');
const img = await call('GET', `/wireless/floors/${floor.json.id}/image`);
ok(img.json.imageData === png, 'read plan image back');
const ap = await call('POST', '/wireless/access-points', {
  name: 'AP-Lobby', ip: '127.0.0.1', floorId: floor.json.id, x: 0.25, y: 0.5,
});
ok(ap.status === 201 && ap.json.status === 'online' && ap.json.building === 'อาคาร A', 'AP created and probed up', ap.json?.status ?? ap.json);
ok(ap.json.pingMs >= 0 && !('snmpVersion' in ap.json), 'AP is ping-only (no SNMP fields)');
const apDead = await call('POST', '/wireless/access-points', { name: 'AP-Dead', ip: '192.0.2.1', floorId: floor.json.id });
ok(apDead.json.status === 'offline', 'unreachable AP offline, no alert on first probe');

// make AP-Lobby go down: point it at an address nothing answers (TEST-NET-1), then run a cycle
await call('PATCH', `/wireless/access-points/${ap.json.id}`, { ip: '192.0.2.2' });
await call('POST', '/telemetry/refresh');
const afterAp = (await call('GET', '/alerts')).json;
const apAlerts = (Array.isArray(afterAp) ? afterAp : afterAp.alerts ?? []).filter(a => a.category === 'Access Point Down' && a.status !== 'resolved');
ok(apAlerts.some(a => a.deviceName === 'AP-Lobby') && !apAlerts.some(a => a.deviceName === 'AP-Dead'), 'AP Down alert only for the AP that was up', apAlerts.map(a => a.deviceName));
await call('PATCH', `/wireless/access-points/${ap.json.id}`, { ip: '127.0.0.1' });
await call('POST', '/telemetry/refresh');
const afterUp = (await call('GET', '/alerts')).json;
ok(!(Array.isArray(afterUp) ? afterUp : afterUp.alerts ?? []).some(a => a.category === 'Access Point Down' && a.deviceName === 'AP-Lobby' && a.status !== 'resolved'), 'AP Down resolved on recovery');

// event log
const logs = (await call('GET', '/syslogs?limit=200')).json;
const tags = new Set((Array.isArray(logs) ? logs : logs.items ?? logs.logs ?? []).map(l => l.tag));
for (const tag of ['%AUTH-4-LOGIN_FAILED', '%NETMON-5-PORT_VLAN', '%NETMON-5-LINK_DISCOVERED', '%NETMON-4-AP_DOWN', '%ENVMON-4-TEMP_HIGH']) {
  ok(tags.has(tag), `event log has ${tag}`);
}

const boot = (await call('GET', '/bootstrap')).json;
ok(Array.isArray(boot.floors) && boot.floors.length === 1 && Array.isArray(boot.configTemplates), 'bootstrap carries floors + templates');
