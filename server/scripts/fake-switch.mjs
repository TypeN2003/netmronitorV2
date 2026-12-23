/**
 * A fake Cisco switch that speaks real SNMP, for testing the collector without hardware.
 *
 *   node scripts/fake-switch.mjs [port] [community] [--name N] [--peer N] [--peer-port P]
 *                                [--temp C] [--flap SECONDS] [--ports N] [--uplinks M]
 *                                [--model 2960] [--svi 305:10.55.10.1/24,99:10.99.3.1/24]
 *
 * Modelled on a Cisco C9200L-24T-4X: 24 copper ports GigabitEthernet1/0/1-24 and four
 * 10G SFP+ uplinks TenGigabitEthernet1/1/1-4.
 *
 *   --name       sysName (default Lab-Core-SW-01)
 *   --peer       LLDP neighbour on the first uplink, Te1/1/1 (default Lab-Dist-SW-01)
 *   --peer-port  the neighbour's interface (default TenGigabitEthernet1/1/1)
 *   --temp       chassis temperature in °C (default 44; try 78 to trip the alert)
 *   --flap       take the first uplink down and up every N seconds, to exercise the
 *                Port Down / Recovery alerts
 *   --ports      copper ports (default 24; 48 for a 48-port model)
 *   --uplinks    SFP+ uplinks (default 4)
 *   --model 2960 a Catalyst WS-C2960-48PST-L instead: FastEthernet0/1-48 with PoE and two
 *                GigabitEthernet0/1-2 uplinks. Serves the Cisco PoE table (milliwatts per
 *                port, indexed group.port = 1.1-1.48) so the PoE column can be tested.
 *                Fa0/1 and the uplink Gi0/1 share PoE key 1.1, like the real switch.
 *   --bind       local address to answer on (default all), e.g. 127.0.0.12, so several fake
 *                switches can share one port like real devices on different IPs
 *   --neighbors  LLDP neighbours instead of --peer, ';'-separated
 *                LOCALPORT=NAME[@MGMT-IP]:REMOTEPORT, e.g.
 *                "TenGigabitEthernet1/1/1=Dist-1@127.0.0.12:Te1/1/1;TenGigabitEthernet1/1/2=Dist-1@127.0.0.12:Te1/1/2"
 *                Each local port is brought up; the same neighbour on several ports is an
 *                EtherChannel. The management IP is what lets discovery reach the neighbour.
 *   --bundle     Port-channels, ';'-separated: NAME=PORT+PORT, e.g.
 *                "Po1=TenGigabitEthernet1/1/1+TenGigabitEthernet1/1/2". Adds an ifType 161 interface
 *                and the ifStackTable rows that say which ports are its members. Neighbours on
 *                ports outside any --bundle are separate cables, even to the same device.
 *   --descr      sysDescr override (to look like another model)
 *   --part       ENTITY-MIB model name override, e.g. WS-C3850-24T
 *   --svi        addressed SVIs ("interface Vlan305") that make this switch the gateway of
 *                those VLANs: ifName Vl<N> plus IP-MIB ipAddrTable. Two switches with the
 *                same VLAN on different subnets = two rows on the VLAN page.
 *
 * Copper port 8 has a failing cable (CRC errors) and a few ports are unplugged, like a
 * real access switch. The first uplink is connected; the other uplinks are empty cages.
 *
 * Two of them make a linked pair for the Topology port labels:
 *   node scripts/fake-switch.mjs 11611
 *   node scripts/fake-switch.mjs 11612 public --name Lab-Dist-SW-01 --peer Lab-Core-SW-01
 *
 * Defaults to udp/11611 with community "public" — an unprivileged port, so it needs no
 * administrator rights. Register it in NetMonitor as 127.0.0.1 with SNMP port 11611.
 *
 * It serves the OIDs the collector actually reads: the system group, ifTable/ifXTable,
 * EtherLike, ENTITY-MIB, the Cisco CPU/memory/temperature/VLAN tables, and a port that
 * is deliberately accumulating CRC errors so the red "faulty port" state can be seen.
 * Counters advance on every poll, which is what makes the traffic deltas non-zero.
 */
import snmp from 'net-snmp';

const positional = process.argv.slice(2).filter((arg, i, all) => !arg.startsWith('--') && !all[i - 1]?.startsWith('--'));
const flag = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
};

const port = Number(positional[0]) || 11611;
const community = positional[1] || 'public';
const sysName = flag('name', 'Lab-Core-SW-01');
const peerName = flag('peer', 'Lab-Dist-SW-01');
const peerPort = flag('peer-port', 'TenGigabitEthernet1/1/1');
const temperature = Number(flag('temp', 44));
const flapSeconds = Number(flag('flap', 0));
const IS_2960 = flag('model', '') === '2960';
const COPPER = Math.max(1, Number(flag('ports', IS_2960 ? 48 : 24)) || (IS_2960 ? 48 : 24));
const UPLINKS = Math.max(0, Number(flag('uplinks', IS_2960 ? 2 : 4)));
const bindAddress = flag('bind', undefined);
/** --neighbors "LOCAL=NAME@IP:REMOTE;..." -> [{ local, name, ip, remotePort }] */
const NEIGHBORS = flag('neighbors', '')
  .split(';')
  .map(entry => entry.trim())
  .filter(Boolean)
  .map(entry => {
    const [local, rest = ''] = entry.split('=');
    const match = rest.match(/^([^@:]+)(?:@([\d.]+))?:(.+)$/);
    if (!match) throw new Error(`--neighbors: cannot read "${entry}"`);
    return { local, name: match[1], ip: match[2] ?? null, remotePort: match[3] };
  });
const NEIGHBOR_LOCALS = new Set(NEIGHBORS.map(n => n.local));

const O = snmp.ObjectType;
const MA = snmp.MaxAccess;

const agent = snmp.createAgent({ port, address: bindAddress, disableAuthorization: false }, (error) => {
  if (error) console.error('[fake-switch]', error);
});

// net-snmp checks the community against its authorizer
const authorizer = agent.getAuthorizer();
authorizer.addCommunity(community);

const mib = agent.getMib();
const startedAt = Date.now();

// ---------------------------------------------------------------- helpers

const scalar = (name, oid, scalarType, value) => {
  mib.registerProvider({ name, type: snmp.MibProviderType.Scalar, oid, scalarType, maxAccess: MA['read-only'] });
  mib.setScalarValue(name, value);
};

const table = (name, oid, columns, indexColumns, rows) => {
  mib.registerProvider({
    name,
    type: snmp.MibProviderType.Table,
    oid,
    maxAccess: MA['not-accessible'],
    tableColumns: columns.map(c => ({
      number: c.number,
      name: c.name,
      type: c.type,
      maxAccess: c.writable ? MA['read-write'] : MA['read-only'],
    })),
    tableIndex: indexColumns.map(columnName => ({ columnName })),
  });
  for (const row of rows) mib.addTableRow(name, row);
};

// ---------------------------------------------------------------- system group

scalar(
  'sysDescr',
  '1.3.6.1.2.1.1.1',
  O.OctetString,
  flag('descr', '') ||
  (IS_2960
    ? 'Cisco IOS Software, C2960 Software (C2960-LANBASEK9-M), Version 15.0(2)SE11, ' +
        'RELEASE SOFTWARE (fc3), Copyright (c) 1986-2017 by Cisco Systems, Inc.'
    : 'Cisco IOS Software [Cupertino], Catalyst L3 Switch Software (CAT9K_IOSXE), Version 17.09.03a, ' +
        'RELEASE SOFTWARE (fc1), Copyright (c) 1986-2023 by Cisco Systems, Inc.')
);
// A Cisco enterprise sysObjectID (1.3.6.1.4.1.9.x), so the collector picks the Cisco MIBs
scalar('sysObjectID', '1.3.6.1.2.1.1.2', O.OID, '1.3.6.1.4.1.9.1.2494');
scalar('sysName', '1.3.6.1.2.1.1.5', O.OctetString, sysName);
scalar('sysLocation', '1.3.6.1.2.1.1.6', O.OctetString, 'Building A - Lab Rack 2');

// sysUpTime has to move, so the uptime string is not frozen
mib.registerProvider({
  name: 'sysUpTime',
  type: snmp.MibProviderType.Scalar,
  oid: '1.3.6.1.2.1.1.3',
  scalarType: O.TimeTicks,
  maxAccess: MA['read-only'],
  handler: (request) => {
    // 148 days of base uptime plus however long this process has been running
    request.instanceNode.value = 148 * 86400 * 100 + Math.floor((Date.now() - startedAt) / 10);
    request.done();
  },
});
mib.setScalarValue('sysUpTime', 148 * 86400 * 100);

// ---------------------------------------------------------------- interfaces

const PORT_COUNT = COPPER + UPLINKS;
const macFor = (i) => Buffer.from([0x00, 0x1a, 0x2b, 0x3c, 0x4d, i % 256]);

/** Copper ports nobody has plugged into, the way a real access switch looks */
const UNPLUGGED = new Set([7, 11, 15, 16, 21, 22, 35, 36, 40, 47]);
/** Access VLANs handed out round-robin; all of them exist in the VTP table below */
const ACCESS_VLANS = [10, 11, 12, 13, 14, 15, 20];

/** ifIndex 1..COPPER are Gi1/0/x; the uplinks follow as Te1/1/1..n (first one connected). */
const describe = (i) => {
  if (i > COPPER) {
    const n = i - COPPER;
    const name = IS_2960 ? `GigabitEthernet0/${n}` : `TenGigabitEthernet1/1/${n}`;
    // With --neighbors the uplinks that have a neighbour are the connected ones
    const up = NEIGHBORS.length > 0 ? NEIGHBOR_LOCALS.has(name) : n === 1;
    return { name, speedMbps: up ? (IS_2960 ? 1000 : 10000) : 0, up, vlan: 1, uplink: true };
  }
  const up = !UNPLUGGED.has(i);
  return {
    name: IS_2960 ? `FastEthernet0/${i}` : `GigabitEthernet1/0/${i}`,
    speedMbps: up ? (IS_2960 ? 100 : 1000) : 0,
    up,
    vlan: i === 8 ? 20 : ACCESS_VLANS[(i - 1) % ACCESS_VLANS.length],
    uplink: false,
  };
};

const ports = Array.from({ length: PORT_COUNT }, (_, index) => {
  const i = index + 1;
  const info = describe(i);
  const busyUplink = info.uplink && info.up;
  return {
    ifIndex: i,
    ...info,
    // Traffic per second, so the deltas between polls are realistic
    inBytesPerSecond: info.up ? (busyUplink ? 180_000_000 : 150_000 * ((i % 9) + 1)) : 0,
    outBytesPerSecond: info.up ? (busyUplink ? 95_000_000 : 90_000 * ((i % 7) + 1)) : 0,
    inOctets: 10_000_000_000 + i * 1_000_000,
    outOctets: 6_000_000_000 + i * 700_000,
    // Port 8 keeps collecting CRC errors: a bad patch cable
    fcsPerSecond: i === 8 ? 3 : 0,
    fcsErrors: i === 8 ? 1204 : 0,
    inErrors: i === 8 ? 980 : 0,
    lastTick: Date.now(),
  };
});
/** The connected uplink: LLDP neighbour, busy traffic, the port --flap toggles */
const uplink = ports.find(p => p.uplink && p.up) ?? ports[0];

/** Advance the counters to "now" before any column is read. */
const advance = () => {
  const now = Date.now();
  for (const port of ports) {
    const elapsed = (now - port.lastTick) / 1000;
    if (elapsed <= 0) continue;
    port.lastTick = now;
    port.inOctets += Math.round(port.inBytesPerSecond * elapsed);
    port.outOctets += Math.round(port.outBytesPerSecond * elapsed);
    port.fcsErrors += Math.round(port.fcsPerSecond * elapsed);
    port.inErrors += Math.round(port.fcsPerSecond * elapsed);
  }
};
setInterval(advance, 1000).unref?.();

table(
  'ifTable',
  '1.3.6.1.2.1.2.2.1',
  [
    { number: 1, name: 'ifIndex', type: O.Integer },
    { number: 2, name: 'ifDescr', type: O.OctetString },
    { number: 3, name: 'ifType', type: O.Integer },
    { number: 5, name: 'ifSpeed', type: O.Gauge },
    { number: 6, name: 'ifPhysAddress', type: O.OctetString },
    { number: 7, name: 'ifAdminStatus', type: O.Integer, writable: true },
    { number: 8, name: 'ifOperStatus', type: O.Integer },
    { number: 13, name: 'ifInDiscards', type: O.Counter },
    { number: 14, name: 'ifInErrors', type: O.Counter },
    { number: 19, name: 'ifOutDiscards', type: O.Counter },
    { number: 20, name: 'ifOutErrors', type: O.Counter },
  ],
  ['ifIndex'],
  ports.map(p => [
    p.ifIndex,
    p.name,
    6, // ethernetCsmacd
    // ifSpeed saturates at 4.29 Gbps, which is why the collector prefers ifHighSpeed
    Math.min(4_294_967_295, p.speedMbps * 1_000_000),
    macFor(p.ifIndex),
    1, // ifAdminStatus up
    p.up ? 1 : 2,
    0,
    p.inErrors,
    0,
    0,
  ])
);

table(
  'ifXTable',
  '1.3.6.1.2.1.31.1.1.1',
  [
    { number: 1, name: 'ifName', type: O.OctetString },
    { number: 6, name: 'ifHCInOctets', type: O.Counter64 },
    { number: 10, name: 'ifHCOutOctets', type: O.Counter64 },
    { number: 15, name: 'ifHighSpeed', type: O.Gauge },
    { number: 18, name: 'ifAlias', type: O.OctetString },
  ],
  [],
  []
);
// ifXTable augments ifTable, so rows are indexed by ifIndex; set them through the MIB tree
mib.unregisterProvider('ifXTable');
mib.registerProvider({
  name: 'ifXTable',
  type: snmp.MibProviderType.Table,
  oid: '1.3.6.1.2.1.31.1.1.1',
  maxAccess: MA['not-accessible'],
  tableColumns: [
    { number: 1, name: 'ifName', type: O.OctetString, maxAccess: MA['read-only'] },
    { number: 6, name: 'ifHCInOctets', type: O.Counter64, maxAccess: MA['read-only'] },
    { number: 10, name: 'ifHCOutOctets', type: O.Counter64, maxAccess: MA['read-only'] },
    { number: 15, name: 'ifHighSpeed', type: O.Gauge, maxAccess: MA['read-only'] },
    { number: 18, name: 'ifAlias', type: O.OctetString, maxAccess: MA['read-only'] },
  ],
  tableAugments: 'ifTable',
  handler: (request) => {
    advance();
    const oid = request.instanceNode.oid ?? '';
    const parts = String(oid).split('.');
    const ifIndex = Number(parts[parts.length - 1]);
    const column = Number(parts[parts.length - 2]);
    const port = ports.find(p => p.ifIndex === ifIndex);
    if (port) {
      if (column === 6) request.instanceNode.value = toCounter64(port.inOctets);
      if (column === 10) request.instanceNode.value = toCounter64(port.outOctets);
    }
    request.done();
  },
});

/** Counter64 goes on the wire as 8 bytes. */
function toCounter64(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(Math.round(value)));
  return buffer;
}

for (const p of ports) {
  mib.addTableRow('ifXTable', [
    p.ifIndex,
    p.name,
    toCounter64(p.inOctets),
    toCounter64(p.outOctets),
    p.speedMbps,
    p === uplink ? `Uplink to ${peerName}` : p.uplink ? '' : `Access port ${p.ifIndex}`,
  ]);
}

// ---------------------------------------------------------------- SVIs (--svi)

const SVIS = String(flag('svi', ''))
  .split(',')
  .map(s => /^(\d{1,4}):(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(s.trim()))
  .filter(Boolean)
  .map((m, i) => ({ vlan: Number(m[1]), ip: m[2], prefix: Number(m[3]), ifIndex: PORT_COUNT + 100 + i }));

const maskOf = (prefix) =>
  [0, 1, 2, 3].map(i => (prefix >= (i + 1) * 8 ? 255 : prefix <= i * 8 ? 0 : 256 - 2 ** (8 - (prefix - i * 8)))).join('.');

for (const svi of SVIS) {
  // propVirtual (53): the collector does not treat it as a port
  mib.addTableRow('ifTable', [svi.ifIndex, `Vlan${svi.vlan}`, 53, 1_000_000_000, macFor(svi.ifIndex), 1, 1, 0, 0, 0, 0]);
  mib.addTableRow('ifXTable', [svi.ifIndex, `Vl${svi.vlan}`, toCounter64(0), toCounter64(0), 1000, '']);
}
table(
  'ipAddrTable',
  '1.3.6.1.2.1.4.20.1',
  [
    { number: 1, name: 'ipAdEntAddr', type: O.IpAddress },
    { number: 2, name: 'ipAdEntIfIndex', type: O.Integer },
    { number: 3, name: 'ipAdEntNetMask', type: O.IpAddress },
  ],
  ['ipAdEntAddr'],
  SVIS.map(s => [s.ip, s.ifIndex, maskOf(s.prefix)])
);
if (SVIS.length > 0) console.log(`[fake-switch] SVIs: ${SVIS.map(s => `Vlan${s.vlan} ${s.ip}/${s.prefix}`).join(', ')}`);

// The FCS column has to keep climbing: the collector judges a port faulty on the
// DELTA since the last poll, so a frozen counter would read as a healthy port.
mib.registerProvider({
  name: 'dot3StatsTable',
  type: snmp.MibProviderType.Table,
  oid: '1.3.6.1.2.1.10.7.2.1',
  maxAccess: MA['not-accessible'],
  tableColumns: [
    { number: 1, name: 'dot3StatsIndex', type: O.Integer, maxAccess: MA['read-only'] },
    { number: 3, name: 'dot3StatsFCSErrors', type: O.Counter, maxAccess: MA['read-only'] },
    { number: 19, name: 'dot3StatsDuplexStatus', type: O.Integer, maxAccess: MA['read-only'] },
  ],
  tableIndex: [{ columnName: 'dot3StatsIndex' }],
  handler: (request) => {
    advance();
    const parts = String(request.instanceNode.oid ?? '').split('.');
    const ifIndex = Number(parts[parts.length - 1]);
    const column = Number(parts[parts.length - 2]);
    const port = ports.find(p => p.ifIndex === ifIndex);
    if (port && column === 3) request.instanceNode.value = port.fcsErrors;
    request.done();
  },
});
for (const p of ports) mib.addTableRow('dot3StatsTable', [p.ifIndex, p.fcsErrors, p.up ? 3 : 1]);

// ---------------------------------------------------------------- Cisco resource MIBs

table(
  'cpmCPUTotalTable',
  '1.3.6.1.4.1.9.9.109.1.1.1.1',
  [
    { number: 1, name: 'cpmCPUTotalIndex', type: O.Integer },
    { number: 7, name: 'cpmCPUTotal1minRev', type: O.Gauge },
    { number: 8, name: 'cpmCPUTotal5minRev', type: O.Gauge },
  ],
  ['cpmCPUTotalIndex'],
  // Deliberately above the 85% alert threshold, so the resource alert path is exercised
  [[1, 90, 88], [2, 94, 92]]
);

table(
  'ciscoMemoryPoolTable',
  '1.3.6.1.4.1.9.9.48.1.1.1',
  [
    { number: 1, name: 'ciscoMemoryPoolType', type: O.Integer },
    { number: 5, name: 'ciscoMemoryPoolUsed', type: O.Gauge },
    { number: 6, name: 'ciscoMemoryPoolFree', type: O.Gauge },
  ],
  ['ciscoMemoryPoolType'],
  // 2.6 GB used of 4 GB = 65%
  [[1, 2_684_354_560, 1_610_612_736]]
);

table(
  'ciscoEnvMonTemperatureStatusTable',
  '1.3.6.1.4.1.9.9.13.1.3.1',
  [
    { number: 1, name: 'ciscoEnvMonTemperatureStatusIndex', type: O.Integer },
    { number: 3, name: 'ciscoEnvMonTemperatureStatusValue', type: O.Gauge },
  ],
  ['ciscoEnvMonTemperatureStatusIndex'],
  [[1, 38], [2, temperature]]
);

// ---------------------------------------------------------------- VLANs

table(
  'vmMembershipTable',
  '1.3.6.1.4.1.9.9.68.1.2.2.1',
  [
    { number: 1, name: 'vmMembershipIndex', type: O.Integer },
    // Writable, so "assign VLAN" on the Ports page can be tested end to end
    { number: 2, name: 'vmVlan', type: O.Integer, writable: true },
  ],
  ['vmMembershipIndex'],
  ports.map(p => [p.ifIndex, p.vlan])
);

table(
  'vtpVlanTable',
  '1.3.6.1.4.1.9.9.46.1.3.1.1',
  [
    { number: 1, name: 'vtpVlanIndex', type: O.Integer },
    { number: 2, name: 'vtpVlanState', type: O.Integer },
    { number: 4, name: 'vtpVlanName', type: O.OctetString },
  ],
  ['vtpVlanIndex'],
  [
    [1, 1, 'default'],
    [10, 1, 'MGMT-CORP'],
    [11, 1, 'DATA-FLOOR1'],
    [12, 1, 'DATA-FLOOR2'],
    [13, 1, 'DATA-FLOOR3'],
    [14, 1, 'DATA-FLOOR4'],
    [15, 1, 'DATA-FLOOR5'],
    [20, 1, 'VOICE-IP'],
  ]
);

// ---------------------------------------------------------------- ENTITY-MIB

table(
  'entPhysicalTable',
  '1.3.6.1.2.1.47.1.1.1.1',
  [
    { number: 1, name: 'entPhysicalIndex', type: O.Integer },
    { number: 5, name: 'entPhysicalClass', type: O.Integer },
    { number: 10, name: 'entPhysicalSoftwareRev', type: O.OctetString },
    { number: 11, name: 'entPhysicalSerialNum', type: O.OctetString },
    { number: 13, name: 'entPhysicalModelName', type: O.OctetString },
  ],
  ['entPhysicalIndex'],
  // class 3 = chassis, which is the row the collector reads for model and firmware
  [
    IS_2960
      ? [1, 3, '15.0(2)SE11', 'FOC1652Z1QX', 'WS-C2960-48PST-L']
      : [1, 3, '17.09.03a', 'FOC2448L0AB', flag('part', '') || `C9200L-${COPPER}T-${UPLINKS}X-E`],
  ]
);

// ---------------------------------------------------------------- PoE (2960 PoE model only)

if (IS_2960) {
  // CISCO-POWER-ETHERNET-EXT-MIB cpeExtPsePortTable, indexed group.port (1.1 - 1.48):
  // column 9 = milliwatts drawn. IP phones ~6 W, access points ~13-15 W, empty ports 0.
  /** Every 10th port has PoE turned off on the switch ("power inline never") */
  const poeOff = (i) => i % 10 === 0;
  const poeMilliwatts = (i) => {
    const p = ports[i - 1];
    if (!p || !p.up || poeOff(i)) return 0;
    if (i % 6 === 0) return 12800 + (i % 5) * 500; // access point
    if (i % 3 === 0) return 5900 + (i % 4) * 200; // IP phone
    return 0; // a PC: link up but draws no power
  };
  table(
    'cpeExtPsePortTable',
    '1.3.6.1.4.1.9.9.402.1.2.1',
    [
      { number: 1, name: 'pseGroup', type: O.Integer },
      { number: 2, name: 'psePort', type: O.Integer },
      { number: 9, name: 'cpeExtPsePortPwrConsumption', type: O.Gauge },
    ],
    ['pseGroup', 'psePort'],
    Array.from({ length: COPPER }, (_, k) => [1, k + 1, poeMilliwatts(k + 1)])
  );
  // POWER-ETHERNET-MIB pethPsePortTable (RFC 3621), same group.port index:
  // adminEnable 1 true / 2 false; detection 1 disabled, 2 searching, 3 deliveringPower
  table(
    'pethPsePortTable',
    '1.3.6.1.2.1.105.1.1.1',
    [
      { number: 1, name: 'pethPsePortGroupIndex', type: O.Integer },
      { number: 2, name: 'pethPsePortIndex', type: O.Integer },
      { number: 3, name: 'pethPsePortAdminEnable', type: O.Integer },
      { number: 6, name: 'pethPsePortDetectionStatus', type: O.Integer },
    ],
    ['pethPsePortGroupIndex', 'pethPsePortIndex'],
    Array.from({ length: COPPER }, (_, k) => {
      const i = k + 1;
      return [1, i, poeOff(i) ? 2 : 1, poeOff(i) ? 1 : poeMilliwatts(i) > 0 ? 3 : 2];
    })
  );
}

// ---------------------------------------------------------------- Port-channels (--bundle)

const BUNDLES = String(flag('bundle', ''))
  .split(';')
  .map(entry => entry.trim())
  .filter(Boolean)
  .map((entry, i) => {
    const [name, members = ''] = entry.split('=');
    const memberPorts = members.split('+').map(m => {
      const found = ports.find(p => p.name === m.trim());
      if (!found) throw new Error(`--bundle: no port named ${m}`);
      return found;
    });
    return { name: name.trim(), memberPorts, ifIndex: PORT_COUNT + 200 + i };
  });

for (const bundle of BUNDLES) {
  // ifType 161 = ieee8023adLag, like a real Port-channel
  mib.addTableRow('ifTable', [bundle.ifIndex, `Port-channel${bundle.name.replace(/\D/g, '')}`, 161, 2_000_000_000, macFor(bundle.ifIndex), 1, 1, 0, 0, 0, 0]);
  mib.addTableRow('ifXTable', [bundle.ifIndex, bundle.name, toCounter64(0), toCounter64(0), 2000, '']);
}
if (BUNDLES.length > 0) {
  // ifStackTable: the Port-channel is the higher layer, each member port a lower layer; status 1 = active
  table(
    'ifStackTable',
    '1.3.6.1.2.1.31.1.2.1',
    [
      { number: 1, name: 'ifStackHigherLayer', type: O.Integer },
      { number: 2, name: 'ifStackLowerLayer', type: O.Integer },
      { number: 3, name: 'ifStackStatus', type: O.Integer },
    ],
    ['ifStackHigherLayer', 'ifStackLowerLayer'],
    BUNDLES.flatMap(b => b.memberPorts.map(m => [b.ifIndex, m.ifIndex, 1]))
  );
}

// ---------------------------------------------------------------- LLDP-MIB

/** Who sits on which port: --neighbors, or the single --peer on the first uplink */
const lldpLinks = (NEIGHBORS.length > 0
  ? NEIGHBORS
  : [{ local: uplink.name, name: peerName, ip: null, remotePort: peerPort }]
).map(n => {
  const local = ports.find(p => p.name === n.local);
  if (!local) throw new Error(`--neighbors: no local port named ${n.local}`);
  return { ...n, portNum: NEIGHBORS.length > 0 ? local.ifIndex : 1, localName: local.name };
});

// lldpLocPortTable: local port number 1 is our uplink (or the ifIndex with --neighbors)
table(
  'lldpLocPortTable',
  '1.0.8802.1.1.2.1.3.7.1',
  [
    { number: 1, name: 'lldpLocPortNum', type: O.Integer },
    { number: 3, name: 'lldpLocPortId', type: O.OctetString },
    { number: 4, name: 'lldpLocPortDesc', type: O.OctetString },
  ],
  ['lldpLocPortNum'],
  lldpLinks.map(l => [l.portNum, l.localName, 'Uplink'])
);

// lldpRemTable, indexed by timeMark.localPortNum.remIndex
table(
  'lldpRemTable',
  '1.0.8802.1.1.2.1.4.1.1',
  [
    { number: 1, name: 'lldpRemTimeMark', type: O.TimeTicks },
    { number: 2, name: 'lldpRemLocalPortNum', type: O.Integer },
    { number: 3, name: 'lldpRemIndex', type: O.Integer },
    { number: 6, name: 'lldpRemPortIdSubtype', type: O.Integer },
    { number: 7, name: 'lldpRemPortId', type: O.OctetString },
    { number: 8, name: 'lldpRemPortDesc', type: O.OctetString },
    { number: 9, name: 'lldpRemSysName', type: O.OctetString },
  ],
  ['lldpRemTimeMark', 'lldpRemLocalPortNum', 'lldpRemIndex'],
  // subtype 5 = interfaceName
  lldpLinks.map(l => [0, l.portNum, 1, 5, l.remotePort, 'Uplink', `${l.name}.lab.local`])
);

// lldpRemManAddrTable: the neighbour's management IPv4 lives in the index
// (timeMark.localPortNum.remIndex.subtype(1).len(4).a.b.c.d), as on real switches
const withIp = lldpLinks.filter(l => l.ip);
if (withIp.length > 0) {
  table(
    'lldpRemManAddrTable',
    '1.0.8802.1.1.2.1.4.2.1',
    [
      { number: 1, name: 'lldpRemManAddrSubtype', type: O.Integer },
      { number: 2, name: 'lldpRemManAddr', type: O.OctetString },
      { number: 3, name: 'lldpRemManAddrIfSubtype', type: O.Integer },
      { number: 101, name: 'manTimeMark', type: O.TimeTicks },
      { number: 102, name: 'manLocalPortNum', type: O.Integer },
      { number: 103, name: 'manRemIndex', type: O.Integer },
    ],
    ['manTimeMark', 'manLocalPortNum', 'manRemIndex', 'lldpRemManAddrSubtype', 'lldpRemManAddr'],
    // ifSubtype 2 = ifIndex
    withIp.map(l => [1, Buffer.from(l.ip.split('.').map(Number)), 2, 0, l.portNum, 1])
  );
}

// ---------------------------------------------------------------- link flapping

if (flapSeconds > 0) {
  let up = true;
  setInterval(() => {
    up = !up;
    mib.setTableSingleCell('ifTable', 8, [uplink.ifIndex], up ? 1 : 2);
    console.log(`[fake-switch] ${uplink.name} is now ${up ? 'up' : 'DOWN'}`);
  }, flapSeconds * 1000);
}

console.log(`[fake-switch] ${sysName} answering SNMP v2c on udp/${port}, community "${community}"${IS_2960 ? ' (WS-C2960-48PST-L, PoE)' : ''}`);
console.log(
  `[fake-switch] LLDP: ${lldpLinks.map(l => `${l.localName} <-> ${l.name}${l.ip ? `@${l.ip}` : ''} ${l.remotePort}`).join(', ')}; temperature ${temperature}°C`
);
if (flapSeconds > 0) console.log(`[fake-switch] flapping ${uplink.name} every ${flapSeconds}s`);
console.log(
  `[fake-switch] ${COPPER} copper + ${UPLINKS} SFP+ uplinks; port 8 failing CRC; unplugged: ${[...UNPLUGGED].filter(n => n <= COPPER).join(', ')}`
);
console.log('[fake-switch] register it as IP 127.0.0.1 with SNMP port', port);
