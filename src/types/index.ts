export type Role = 'Admin' | 'Engineer' | 'Viewer';

export interface UserPermissions {
  canEditDevices: boolean;
  canManageUsers: boolean;
  canEditTopology: boolean;
  canImportConfig: boolean;
  canAcknowledgeAlerts: boolean;
  canModifySettings: boolean;
  canRebootDevices: boolean;
}

export interface User {
  id: string;
  name: string;
  email: string;
  password?: string;
  role: Role;
  avatar?: string;
  department: string;
  status: 'Active' | 'Suspended';
  createdAt: string;
  lastLogin: string;
  permissions: UserPermissions;
}

export type DeviceType = 
  | 'Router' 
  | 'Core Switch' 
  | 'Distribution Switch' 
  | 'Edge Switch' 
  | 'Firewall' 
  | 'Server';

/**
 * Why a device has its status, from the ICMP ping + SNMP poll of the last cycle
 * (ทก. 2.4.2.1-2). Mirrors DeviceStatusReason in server/src/services/serialize.ts.
 *
 *   ok           ping and SNMP answered, under every threshold      -> online
 *   thresholds   SNMP answered, CPU or RAM over its threshold       -> warning
 *   icmp_timeout neither ping nor SNMP answered                     -> offline
 *   snmp_silent  ping answers, SNMP does not (agent / ACL / community) -> warning
 *   icmp_blocked SNMP answers, ping does not (firewall drops echo)  -> online
 */
export type DeviceStatusReason = 'ok' | 'thresholds' | 'icmp_timeout' | 'snmp_silent' | 'icmp_blocked';

/**
 * A device as the API returns it.
 *
 * Fields marked "Admin / Engineer" are absent for a Viewer, who only gets the status
 * summary (ทก. 2.3.6.2.3) and `restricted: true`. Absent means withheld, not zero:
 * render "—" or hide the widget, never fall back to 0.
 */
export interface NetworkDevice {
  id: string;
  name: string;
  ip: string;
  /** Admin / Engineer */
  mac?: string;
  type: DeviceType;
  vendor: string;
  model: string;
  location: string;
  rack: string;
  /** Faculty asset number (เลขครุภัณฑ์); "" = not recorded. Not sent to Viewers. */
  assetNumber?: string;
  status: 'online' | 'warning' | 'offline';
  /** Absent only on a device polled before the ICMP probe existed. */
  statusReason?: DeviceStatusReason;
  /** True on the Viewer summary: the deep fields below were withheld. */
  restricted?: true;
  /**
   * Viewer summary only: whether CPU / RAM is over its threshold, so the Dashboard can
   * split Warning into CPU / Memory (ทก. 2.3.2.1) without the percentages.
   * Absent when SNMP did not answer last cycle. Admin / Engineer compare cpu / ram instead.
   */
  overThreshold?: { cpu: boolean; ram: boolean };
  uptime: string;
  /** Admin / Engineer. 0 while statusReason is icmp_timeout / snmp_silent (nothing was read). */
  cpu?: number;
  /** Admin / Engineer. 0 while statusReason is icmp_timeout / snmp_silent (nothing was read). */
  ram?: number;
  /** Admin / Engineer. °C, or null when the device has no temperature sensor we can read over SNMP. */
  temp?: number | null;
  /** Admin / Engineer */
  portsTotal?: number;
  /** Admin / Engineer */
  portsUp?: number;
  /** Admin / Engineer. ICMP echo round trip in ms; 0 when ping did not answer (see icmpAlive). */
  pingMs?: number;
  /** Admin / Engineer. SNMP response time of the last poll in ms; 0 when SNMP did not answer. */
  snmpMs?: number;
  /** Admin / Engineer. Last ICMP echo answered; absent = not pinged yet. */
  icmpAlive?: boolean;
  trafficInMbps?: number;
  trafficOutMbps?: number;
  lastSeen: string;
  /** Admin / Engineer */
  firmware?: string;
  config?: string;
  /**
   * Never sent by the API: community strings are credentials and stay on the server.
   * Present only on a device object being submitted for create/update.
   */
  snmpCommunity?: string;

  // ---- Collector fields (set by the backend; absent in a device being created) ----
  /** SNMP transport the collector uses for this device. */
  snmpVersion?: '2c' | '3';
  snmpPort?: number;
  snmpV3User?: string;
  snmpV3SecurityLevel?: 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
  snmpV3AuthProtocol?: 'md5' | 'sha' | 'sha224' | 'sha256' | 'sha384' | 'sha512';
  snmpV3PrivProtocol?: 'des' | 'aes' | 'aes256b' | 'aes256r';
  snmpV3Context?: string;
  /** False pauses polling without deleting the device. */
  pollEnabled?: boolean;
  /** True when a write credential exists, so ports can be shut from NetMonitor. */
  canWriteSnmp?: boolean;
  /** SSH login for config pulls (ทก. 2.3.8.2). The password itself never reaches the browser. */
  sshUsername?: string;
  sshPort?: number;
  /** True when a username and password are stored, so "Pull over SSH" can run. */
  canSsh?: boolean;
  /** The SSH config pull speaks Cisco IOS only; false for servers and other vendors */
  sshPullSupported?: boolean;
  hasSshEnableSecret?: boolean;
  /** SHA-256 of the host key recorded on the first pull (trust on first use). */
  sshHostKey?: string;
  lastSshPullAt?: string;
  /** Why the last poll failed, or which metrics the agent did not answer. */
  lastError?: string;
  lastPolledAt?: string;
}

export interface PortInfo {
  /** 1-based position in the port grid. Stable across polls. */
  id: number;
  /** The port's real SNMP identity. Absent only for ports from before the backend existed. */
  ifIndex?: number;
  name: string;
  status: 'up' | 'down' | 'warning' | 'error';
  // Why an 'error' (faulty) port is broken
  fault?: 'crc' | 'errdisable';
  speed: string;
  duplex: 'Full' | 'Half' | 'Auto';
  vlan: number;
  vlanName: string;
  poeWatts: number;
  /** From POWER-ETHERNET-MIB; absent = the switch reports no PoE for this port */
  poeStatus?: 'delivering' | 'searching' | 'disabled' | 'fault';
  inTrafficMbps: number;
  outTrafficMbps: number;
  errorDiscards: number;
  connectedDevice?: string;
  connectedMac?: string;
  adminUp: boolean;
  portType: 'RJ45' | 'SFP' | 'SFP+' | 'QSFP';
  /** Learned over LLDP/CDP: the device and interface at the other end of the cable. */
  neighborName?: string;
  neighborPort?: string;
  /** Raise Down/Recovery alerts for this port even without a neighbour or Topology link. */
  monitored?: boolean;
  /** Marked broken by a person: damage SNMP cannot see (a dead jack just reads "down"). */
  manualFault?: boolean;
  manualFaultNote?: string;
  manualFaultBy?: string;
  manualFaultAt?: string;
}

export interface VlanInfo {
  /** Row id. One row = one VLAN number on one gateway switch */
  id: string;
  /** The 802.1Q VLAN number; the same number can appear once per building's switch */
  vlanId: number;
  /** Gateway switch (its SVI routes this VLAN); absent = seen only at layer 2 */
  deviceId?: string;
  deviceName?: string;
  /** Devices whose ports count toward this row: the gateway and the switches below it */
  memberDeviceIds: string[];
  name: string;
  subnet: string;
  gateway: string;
  activePorts: number;
  dhcpTotal: number;
  dhcpUsed: number;
  trafficRateMbps: number;
  status: 'active' | 'degraded';
  description: string;
  /** True when the collector learned this VLAN from a switch rather than a human adding it. */
  discovered?: boolean;
  // ---- building -> floor -> room -> devices ----
  /** A floor plan (building + floor) from the Access Points page */
  floorId?: string;
  room: string;
  purpose: VlanPurpose;
  /** manual = placed by a person (rules skip it), rule = a VlanRule matched, auto = unplaced, purpose guessed */
  assignedBy: 'manual' | 'rule' | 'auto';
  ruleId?: string;
}

export type VlanPurpose = 'pc' | 'server' | 'ap' | 'management' | 'voice' | 'other';

/** Places VLANs from the faculty's numbering plan; every condition set must match. */
export interface VlanRule {
  id: string;
  name: string;
  sortOrder: number;
  vlanFrom?: number;
  vlanTo?: number;
  subnetPrefix: string;
  nameContains: string;
  /** Only VLANs routed by this switch */
  gatewayDeviceId?: string;
  floorId?: string;
  room: string;
  /** '' = guess from the VLAN name */
  purpose: VlanPurpose | '';
  createdAt: string;
  updatedAt: string;
}

export interface AccessPoint {
  id: string;
  name: string;
  ip: string;
  /** Admin / Engineer only — a Viewer's copy has no mac, pingMs, lastError, cpu, ram, retryRate (ทก. 2.3.6.2.3) */
  mac?: string;
  location: string;
  /** เลขครุภัณฑ์; "" = not recorded */
  assetNumber?: string;
  building: string;
  floor: string;
  ssidList: string[];
  channels: {
    band24: number;
    band5: number;
    band6?: number;
  };
  txPowerDbm: number;
  channelWidthMhz: number;
  rssiAvg: number;
  connectedClients: number;
  cpu?: number;
  ram?: number;
  retryRate?: number;
  status: 'online' | 'warning' | 'offline';
  model: string;
  uptime: string;
  // ---- Floor plan placement (ทก. 2.3.5.1.2) ----
  floorId?: string;
  /** 0..1 of the floor plan image width / height */
  x?: number;
  y?: number;
  // ---- ICMP ping behind Up/Down ----
  pingMs?: number;
  lastSeen?: string;
  lastError?: string;
  lastPolledAt?: string;
  pollEnabled?: boolean;
  /** true = Viewer copy with the fields above stripped by the server */
  restricted?: boolean;
}

/** One floor plan. The image itself is fetched separately (it is large). */
export interface FloorPlan {
  id: string;
  building: string;
  name: string;
  sortOrder: number;
  hasImage: boolean;
  updatedAt: string;
}

/** Starting configuration offered in the Config import dialog (ทก. 2.3.8.3). */
export interface ConfigTemplate {
  id: string;
  name: string;
  description: string;
  deviceType: string;
  vendor: string;
  format: 'cisco_ios' | 'fortios' | 'json' | 'generic';
  content: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ClientSession {
  id: string;
  hostname: string;
  ip: string;
  mac: string;
  connectedNode: string;
  nodeType: 'AP' | 'Switch';
  vlanId: number;
  ssid?: string;
  band?: '2.4 GHz' | '5 GHz' | '6 GHz' | 'Ethernet';
  rssi: number;
  rxRateMbps: number;
  txRateMbps: number;
  duration: string;
  osVendor: string;
  osType: 'Apple' | 'Android' | 'Windows' | 'Linux' | 'IoT';
  status: 'active' | 'idle';
}

export interface TopologyNode {
  id: string;
  label: string;
  ip: string;
  /** 0 = ISP / Internet (the Internet node the poller keeps); 1-5 = Router .. Access. Shown as layer tier + 1. */
  tier: 0 | 1 | 2 | 3 | 4 | 5;
  type: 'wan' | 'router' | 'firewall' | 'core_switch' | 'dist_switch' | 'edge_ap' | 'host_group' | 'server';
  status: 'online' | 'warning' | 'offline';
  x: number;
  y: number;
  groupCount?: number;
  isCollapsed?: boolean;
  subClients?: string[];
  model?: string;
  /** Set when this node mirrors a monitored device's live status. */
  deviceId?: string;
}

export interface TopologyLink {
  id: string;
  source: string;
  target: string;
  speed: string;
  linkType: 'fiber_10g' | 'copper_1g' | 'fiber_40g' | 'trunk';
  status: 'up' | 'degraded' | 'down';
  /** Interface at each end, e.g. Gi1/0/48 -> Gi1/0/1 (ทก. 2.3.4.3) */
  sourcePort?: string;
  targetPort?: string;
  /** True when the ports were learned over LLDP/CDP rather than typed in. */
  discovered?: boolean;
  /** straight line, or right-angle bends going horizontal (hv) / vertical (vh) first */
  route?: TopologyLinkRoute;
  /** Bend points between the two ends, in canvas pixels */
  points?: TopologyPoint[];
  /** Physical cables bundled into the link (EtherChannel / LACP); 1 = a single cable */
  members?: number;
}

export type TopologyLinkRoute = 'straight' | 'hv' | 'vh';
export interface TopologyPoint {
  x: number;
  y: number;
}

export interface AlertNote {
  id: string;
  author: string;
  role: Role;
  timestamp: string;
  text: string;
}

export interface IncidentAlert {
  id: string;
  timestamp: string;
  deviceName: string;
  deviceIp: string;
  severity: 'critical' | 'warning' | 'info';
  category: string;
  /** The port or VLAN inside the device this alert is about; absent = the device itself. */
  subject?: string;
  message: string;
  categoryTh?: string;
  messageTh?: string;
  status: 'active' | 'acknowledged' | 'resolved';
  acknowledgedBy?: string;
  acknowledgedAt?: string;
  notes: AlertNote[];
}

export interface SyslogEntry {
  id: string;
  timestamp: string;
  facility: string;
  severity: 'Emergency' | 'Alert' | 'Critical' | 'Error' | 'Warning' | 'Notice' | 'Info';
  host: string;
  ip: string;
  tag: string;
  message: string;
}

export interface ConfigBackup {
  id: string;
  deviceId: string;
  deviceName: string;
  deviceIp: string;
  deviceType: DeviceType;
  versionTag: string;
  timestamp: string;
  sizeKb: number;
  checksumSha256: string;
  triggeredBy: string;
  triggerType: 'scheduled' | 'manual' | 'pre-change';
  configContent: string;
  format: 'cisco_ios' | 'fortios' | 'json' | 'generic';
  notes?: string;
}

export interface BackupPolicy {
  lastGlobalBackup?: string;
}

export interface SystemSettings {
  snmpInterval: number;
  // ---- Admin / Engineer only: a Viewer gets just snmpInterval + the thresholds below ----
  pingTimeoutMs?: number;
  packetLossThreshold?: number;
  // ---- Alert thresholds (ทก. 2.3.11.1.3-4), read by the collector every cycle ----
  cpuThreshold: number;
  ramThreshold: number;
  tempThreshold: number;
  /** % of a port's negotiated speed */
  portUtilThreshold: number;
  /** Mbps per VLAN; 0 = off */
  vlanTrafficThresholdMbps: number;
  /** Telegram/email when an Admin account signs in (ทก. 2.3.11.2.1) */
  notifyAdminLogin?: boolean;
  /**
   * Write-only. The API never returns the bot token (it is a credential), so this
   * is only ever set on a settings object being submitted. Send it empty to keep
   * whatever the server already has.
   */
  telegramBotToken?: string;
  /** True when a bot token is stored on the server. */
  telegramBotTokenSet?: boolean;
  telegramChatId?: string;
  telegramEnabled?: boolean;
  telegramNotifyRecovery?: boolean;
  telegramMinSeverity?: 'info' | 'warning' | 'critical';
  telegramCooldownMinutes?: number;
  sessionTimeoutMinutes?: number;
  /** Comma separated IPv4 list pinged for the Internet node; '' = check off. Admin / Engineer only. */
  internetTargets?: string;
  backupPolicy?: BackupPolicy;
}

// ---------------------------------------------------------------- collector API shapes

/** Result of POST /api/devices/test-snmp — what an address answered, before saving it. */
export type SnmpProbeResult =
  | { reachable: false; error: string; responseMs: number }
  | {
      reachable: true;
      responseMs: number;
      /** Inventory fields read off the device, used to pre-fill the form. */
      suggested: {
        name?: string;
        vendor?: string;
        model?: string;
        firmware?: string;
        location?: string;
        mac?: string;
      };
      metrics: { cpu: number; ram: number; temp: number | null; uptime: string };
      sysDescr: string;
      serial?: string;
      interfaceCount: number;
      physicalPortCount: number;
      portsUp: number;
      vlans: Array<{ id: number; name: string }>;
      /** Metrics the agent did not answer, so the UI can explain a 0% reading. */
      missing: string[];
    };

/** Collector health, for the Settings page and the header's last-sync line. */
export interface TelemetryStatus {
  pollerEnabled: boolean;
  intervalSeconds: number;
  timeoutMs: number;
  concurrency: number;
  cpuThreshold: number;
  ramThreshold: number;
  deviceCount: number;
  pollableCount: number;
  sampleCount: number;
  lastCycle: {
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    polled: number;
    reachable: number;
    failed: number;
    skipped: number;
    /** error / responseMs are left out for Viewer (device detail, ทก. 2.3.6.2.3). */
    devices: Array<{ id: string; name: string; ip: string; ok: boolean; error?: string; responseMs?: number }>;
  } | null;
  /** Syslog receiver on UDP 514 (ทก. 2.3.7.4). null for Viewer, who cannot open the Event Log. */
  syslog?: {
    enabled: boolean;
    listening: boolean;
    port: number;
    error: string | null;
    received: number;
    stored: number;
    droppedUnknown: number;
    droppedMalformed: number;
    lastReceivedAt: string | null;
    unknownSources: string[];
  } | null;
  serverTime: string;
}

export interface TrafficPoint {
  time: string;
  inbound: number;
  outbound: number;
}

export interface ResourcePoint {
  time: string;
  cpu: number;
  ram: number;
  /** null when no device in the bucket has a readable sensor */
  temp: number | null;
  pingMs: number;
}

/** Stored telemetry bucketed for the Dashboard and Statistics charts. */
export interface TelemetryHistory {
  unit: 'Mbps';
  hours: number;
  points: number;
  sampleCount: number;
  traffic: TrafficPoint[];
  resource: ResourcePoint[];
}

/** Busiest ports network-wide — the Statistics page's top talkers. */
export interface TopPortRow {
  deviceName: string;
  deviceIp: string;
  portName: string;
  vlan: number;
  vlanName: string;
  inMbps: number;
  outMbps: number;
  totalMbps: number;
  connectedMac?: string;
}
