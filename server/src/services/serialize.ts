import { internetTargetsOf } from './internet-check.js';
import type {
  AccessPoint,
  Alert,
  AlertNote,
  Backup,
  ClientSession,
  ConfigTemplate,
  Device,
  Floor,
  Port,
  Settings,
  Syslog,
  TopologyLink,
  TopologyNode,
  User,
  Vlan,
  VlanRule,
} from '@prisma/client';
import { sshPullSupported } from '../utils/ssh-support.js';

/**
 * Row -> JSON shaping.
 *
 * Every function here produces exactly the shape declared in the frontend's
 * src/types/index.ts, so pages can consume API responses without a mapping layer.
 * BigInt columns never leave this module: JSON.stringify throws on them.
 */

export const serializeUser = (user: User) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  avatar: user.avatar ?? undefined,
  department: user.department,
  status: user.status,
  createdAt: user.createdAt,
  lastLogin: user.lastLogin,
  permissions: {
    canEditDevices: user.canEditDevices,
    canManageUsers: user.canManageUsers,
    canEditTopology: user.canEditTopology,
    canImportConfig: user.canImportConfig,
    canAcknowledgeAlerts: user.canAcknowledgeAlerts,
    canModifySettings: user.canModifySettings,
    canRebootDevices: user.canRebootDevices,
  },
  // password is never serialized, not even for Admins
});

export const serializeDevice = (device: Device) => ({
  id: device.id,
  name: device.name,
  ip: device.ip,
  mac: device.mac,
  type: device.type,
  vendor: device.vendor,
  model: device.model,
  location: device.location,
  rack: device.rack,
  assetNumber: device.assetNumber,
  status: device.status,
  uptime: device.uptime,
  cpu: device.cpu,
  ram: device.ram,
  temp: device.temp,
  portsTotal: device.portsTotal,
  portsUp: device.portsUp,
  pingMs: device.pingMs,
  trafficInMbps: device.trafficInMbps,
  trafficOutMbps: device.trafficOutMbps,
  lastSeen: device.lastSeen,
  firmware: device.firmware,
  config: device.config ?? undefined,
  // Collector configuration and diagnostics
  snmpVersion: device.snmpVersion,
  snmpPort: device.snmpPort,
  snmpV3User: device.snmpV3User ?? undefined,
  snmpV3SecurityLevel: device.snmpV3SecurityLevel ?? undefined,
  snmpV3AuthProtocol: device.snmpV3AuthProtocol ?? undefined,
  snmpV3PrivProtocol: device.snmpV3PrivProtocol ?? undefined,
  snmpV3Context: device.snmpV3Context ?? undefined,
  pollEnabled: device.pollEnabled,
  // Whether a write credential exists, never the credential itself
  canWriteSnmp: device.snmpVersion === '3' || Boolean(device.snmpWriteCommunity),
  // SSH login for config pulls (ทก. 2.3.8.2): the username and whether a password is
  // stored, never the password or enable secret themselves
  sshUsername: device.sshUsername ?? undefined,
  sshPort: device.sshPort,
  canSsh: Boolean(device.sshUsername && device.sshPassword),
  // The pull speaks Cisco IOS only; servers and other vendors are left out of the picker
  sshPullSupported: sshPullSupported(device),
  hasSshEnableSecret: Boolean(device.sshEnableSecret),
  sshHostKey: device.sshHostKey ?? undefined,
  lastSshPullAt: device.lastSshPullAt ?? undefined,
  lastError: device.lastError ?? undefined,
  lastPolledAt: device.lastPolledAt ?? undefined,
  // ICMP + SNMP outcome of the last cycle (ทก. 2.4.2.1-2)
  statusReason: (device.statusReason ?? undefined) as DeviceStatusReason | undefined,
  icmpAlive: device.icmpAlive ?? undefined,
  snmpMs: device.snmpMs,
  // Community strings and the v3 auth/priv keys are credentials: never serialized
});

/** statusReason values the poller writes; mirrors DeviceStatusReason in src/types/index.ts. */
export type DeviceStatusReason = 'ok' | 'thresholds' | 'icmp_timeout' | 'snmp_silent' | 'icmp_blocked';

/** SNMP answered on the last cycle. null = not polled since statusReason existed. */
const snmpAnswered = (reason: string | null): boolean | null =>
  reason === null ? null : reason !== 'icmp_timeout' && reason !== 'snmp_silent';

/**
 * What a Viewer may see of a device (ทก. 2.3.6.2.3: Dashboard, Topology and the
 * Online / Offline / Warning status only) plus what search and filter need
 * (ทก. 2.3.10: name, IP, model, location, type).
 *
 * Left out on purpose, because they are the "deep detail" ทก. 2.3.6.2.1-2 reserves for
 * Admin / Engineer: CPU, RAM, temperature, traffic, port counts, response times,
 * lastError (it quotes SNMP errors), SNMP settings, config, firmware and MAC.
 */
export const serializeDeviceSummary = (device: Device, thresholds?: DeviceThresholds) => ({
  id: device.id,
  name: device.name,
  ip: device.ip,
  type: device.type,
  vendor: device.vendor,
  model: device.model,
  location: device.location,
  rack: device.rack,
  status: device.status,
  statusReason: (device.statusReason ?? undefined) as DeviceStatusReason | undefined,
  uptime: device.uptime,
  lastSeen: device.lastSeen,
  lastPolledAt: device.lastPolledAt ?? undefined,
  // The Dashboard splits Warning into CPU / Memory (ทก. 2.3.2.1), which every role sees.
  // Over-or-not flags give it that without handing out the percentages.
  overThreshold:
    thresholds && snmpAnswered(device.statusReason ?? (device.status === 'offline' ? 'icmp_timeout' : 'ok'))
      ? { cpu: device.cpu >= thresholds.cpuThreshold, ram: device.ram >= thresholds.ramThreshold }
      : undefined,
  /** Tells the UI the deep fields were withheld, not zero. */
  restricted: true as const,
});

export interface DeviceThresholds {
  cpuThreshold: number;
  ramThreshold: number;
}

/** Full record for Admin / Engineer, the status-only summary for everyone else. */
export const serializeDeviceForRole = (device: Device, role: string, thresholds?: DeviceThresholds) =>
  role === 'Admin' || role === 'Engineer' ? serializeDevice(device) : serializeDeviceSummary(device, thresholds);

/**
 * GET /api/devices/:id/status: the result of the last cycle, read from the database.
 * `lastError` and the ICMP / SNMP round-trip times only for Admin / Engineer: response
 * times are device detail (ทก. 2.3.6.2.3), a Viewer gets the alive / ok flags.
 */
export const serializeDeviceStatus = (device: Device, role: string) => {
  const snmpOk = snmpAnswered(device.statusReason);
  if (role !== 'Admin' && role !== 'Engineer') {
    return {
      id: device.id,
      name: device.name,
      ip: device.ip,
      status: device.status,
      statusReason: (device.statusReason ?? null) as DeviceStatusReason | null,
      icmp: { alive: device.icmpAlive ?? null },
      snmp: { ok: snmpOk },
      lastSeen: device.lastSeen,
      lastPolledAt: device.lastPolledAt ?? null,
      restricted: true as const,
    };
  }
  return {
    id: device.id,
    name: device.name,
    ip: device.ip,
    status: device.status,
    statusReason: (device.statusReason ?? null) as DeviceStatusReason | null,
    icmp: {
      alive: device.icmpAlive ?? null,
      rttMs: device.icmpAlive ? device.pingMs : null,
    },
    snmp: {
      ok: snmpOk,
      rttMs: snmpOk ? device.snmpMs : null,
    },
    lastSeen: device.lastSeen,
    lastPolledAt: device.lastPolledAt ?? null,
    ...(role === 'Admin' || role === 'Engineer' ? { lastError: device.lastError ?? null } : {}),
  };
};

export const serializePort = (port: Port) => ({
  id: port.portId,
  ifIndex: port.ifIndex,
  name: port.name,
  status: port.status,
  fault: port.fault ?? undefined,
  speed: port.speed,
  duplex: port.duplex,
  vlan: port.vlan,
  vlanName: port.vlanName,
  poeWatts: port.poeWatts,
  poeStatus: port.poeStatus ?? undefined,
  inTrafficMbps: port.inTrafficMbps,
  outTrafficMbps: port.outTrafficMbps,
  errorDiscards: port.errorDiscards,
  connectedDevice: port.connectedDevice ?? undefined,
  connectedMac: port.connectedMac ?? undefined,
  adminUp: port.adminUp,
  portType: port.portType,
  neighborName: port.neighborName ?? undefined,
  neighborPort: port.neighborPort ?? undefined,
  monitored: port.monitored,
  manualFault: port.manualFault === true,
  manualFaultNote: port.manualFaultNote ?? undefined,
  manualFaultBy: port.manualFaultBy ?? undefined,
  manualFaultAt: port.manualFaultAt ?? undefined,
});

export const serializeVlan = (vlan: Vlan & { device?: { name: string } | null }) => ({
  id: vlan.id,
  vlanId: vlan.vlanId,
  // The gateway switch (its SVI routes this VLAN); none = seen only at layer 2
  deviceId: vlan.deviceId ?? undefined,
  deviceName: vlan.device?.name ?? undefined,
  memberDeviceIds: vlan.memberDeviceIds ?? [],
  name: vlan.name,
  subnet: vlan.subnet,
  gateway: vlan.gateway,
  activePorts: vlan.activePorts,
  dhcpTotal: vlan.dhcpTotal,
  dhcpUsed: vlan.dhcpUsed,
  trafficRateMbps: vlan.trafficRateMbps,
  status: vlan.status,
  description: vlan.description,
  discovered: vlan.discovered,
  floorId: vlan.floorId ?? undefined,
  room: vlan.room,
  purpose: vlan.purpose,
  assignedBy: vlan.assignedBy,
  ruleId: vlan.ruleId ?? undefined,
});

export const serializeVlanRule = (rule: VlanRule) => ({
  id: rule.id,
  name: rule.name,
  sortOrder: rule.sortOrder,
  vlanFrom: rule.vlanFrom ?? undefined,
  vlanTo: rule.vlanTo ?? undefined,
  subnetPrefix: rule.subnetPrefix,
  nameContains: rule.nameContains,
  gatewayDeviceId: rule.gatewayDeviceId ?? undefined,
  floorId: rule.floorId ?? undefined,
  room: rule.room,
  purpose: rule.purpose,
  createdAt: rule.createdAt,
  updatedAt: rule.updatedAt,
});

export const serializeAccessPoint = (ap: AccessPoint) => {
  let ssidList: string[] = [];
  try {
    const parsed = JSON.parse(ap.ssidList);
    if (Array.isArray(parsed)) ssidList = parsed.map(String);
  } catch {
    ssidList = [];
  }
  return {
    id: ap.id,
    name: ap.name,
    ip: ap.ip,
    mac: ap.mac,
    location: ap.location,
    assetNumber: ap.assetNumber,
    building: ap.building,
    floor: ap.floor,
    ssidList,
    channels: { band24: ap.channel24, band5: ap.channel5, band6: ap.channel6 ?? undefined },
    txPowerDbm: ap.txPowerDbm,
    channelWidthMhz: ap.channelWidthMhz,
    rssiAvg: ap.rssiAvg,
    connectedClients: ap.connectedClients,
    cpu: ap.cpu,
    ram: ap.ram,
    retryRate: ap.retryRate,
    status: ap.status,
    model: ap.model,
    uptime: ap.uptime,
    // Floor plan placement and the ping behind Up/Down
    floorId: ap.floorId ?? undefined,
    x: ap.x ?? undefined,
    y: ap.y ?? undefined,
    pingMs: ap.pingMs,
    lastSeen: ap.lastSeen,
    lastError: ap.lastError ?? undefined,
    lastPolledAt: ap.lastPolledAt ?? undefined,
    pollEnabled: ap.pollEnabled,
  };
};

/**
 * AP as a given role may see it. Viewer keeps what the floor plan and Up/Down status need
 * (ทก. 2.3.5.1.2, 2.3.6.2.3) and loses device detail: MAC, ping time, last error text,
 * CPU, RAM and retry rate. `restricted: true` tells the UI they were withheld, not zero.
 */
export const serializeAccessPointForRole = (ap: AccessPoint, role: string) => {
  const full = serializeAccessPoint(ap);
  if (role === 'Admin' || role === 'Engineer') return full;
  const { mac: _mac, assetNumber: _assetNumber, pingMs: _pingMs, lastError: _lastError, cpu: _cpu, ram: _ram, retryRate: _retryRate, ...rest } = full;
  return { ...rest, restricted: true as const };
};

/** Floor list entry. The plan image is fetched on its own (GET /floors/:id/image). */
export const serializeFloor = (floor: Floor) => ({
  id: floor.id,
  building: floor.building,
  name: floor.name,
  sortOrder: floor.sortOrder,
  hasImage: Boolean(floor.imageData),
  updatedAt: floor.updatedAt,
});

export const serializeConfigTemplate = (template: ConfigTemplate) => ({
  id: template.id,
  name: template.name,
  description: template.description,
  deviceType: template.deviceType,
  vendor: template.vendor,
  format: template.format,
  content: template.content,
  createdBy: template.createdBy,
  createdAt: template.createdAt,
  updatedAt: template.updatedAt,
});

export const serializeClient = (client: ClientSession) => ({
  id: client.id,
  hostname: client.hostname,
  ip: client.ip,
  mac: client.mac,
  connectedNode: client.connectedNode,
  nodeType: client.nodeType,
  vlanId: client.vlanId,
  ssid: client.ssid ?? undefined,
  band: client.band ?? undefined,
  rssi: client.rssi,
  rxRateMbps: client.rxRateMbps,
  txRateMbps: client.txRateMbps,
  duration: client.duration,
  osVendor: client.osVendor,
  osType: client.osType,
  status: client.status,
});

export const serializeTopologyNode = (node: TopologyNode) => ({
  id: node.id,
  label: node.label,
  ip: node.ip,
  tier: node.tier,
  type: node.type,
  status: node.status,
  x: node.x,
  y: node.y,
  groupCount: node.groupCount ?? undefined,
  isCollapsed: node.isCollapsed,
  model: node.model ?? undefined,
  deviceId: node.deviceId ?? undefined,
});

export const serializeTopologyLink = (link: TopologyLink) => ({
  id: link.id,
  source: link.source,
  target: link.target,
  speed: link.speed,
  linkType: link.linkType,
  status: link.status,
  sourcePort: link.sourcePort ?? undefined,
  targetPort: link.targetPort ?? undefined,
  discovered: link.discovered,
  route: link.route ?? 'straight',
  points: Array.isArray(link.points) ? (link.points as Array<{ x: number; y: number }>) : [],
  members: link.members ?? 1,
});

export const serializeAlert = (alert: Alert & { notes?: AlertNote[] }) => ({
  id: alert.id,
  timestamp: alert.timestamp,
  deviceName: alert.deviceName,
  deviceIp: alert.deviceIp,
  severity: alert.severity,
  category: alert.category,
  subject: alert.subject ?? undefined,
  message: alert.message,
  categoryTh: alert.categoryTh ?? undefined,
  messageTh: alert.messageTh ?? undefined,
  status: alert.status,
  acknowledgedBy: alert.acknowledgedBy ?? undefined,
  acknowledgedAt: alert.acknowledgedAt ?? undefined,
  notes: (alert.notes ?? []).map(note => ({
    id: note.id,
    author: note.author,
    role: note.role,
    timestamp: note.timestamp,
    text: note.text,
  })),
});

export const serializeSyslog = (log: Syslog) => ({
  id: log.id,
  timestamp: log.timestamp,
  facility: log.facility,
  severity: log.severity,
  host: log.host,
  ip: log.ip,
  tag: log.tag,
  message: log.message,
});

export const serializeBackup = (backup: Backup) => ({
  id: backup.id,
  deviceId: backup.deviceId ?? '',
  deviceName: backup.deviceName,
  deviceIp: backup.deviceIp,
  deviceType: backup.deviceType,
  versionTag: backup.versionTag,
  timestamp: backup.timestamp,
  sizeKb: backup.sizeKb,
  checksumSha256: backup.checksumSha256,
  triggeredBy: backup.triggeredBy,
  triggerType: backup.triggerType,
  configContent: backup.configContent,
  format: backup.format,
  notes: backup.notes ?? undefined,
});

/**
 * Settings as a Viewer may see them: only what Viewer pages read (Dashboard Warning split
 * by CPU / Memory, Devices status colours, the refresh interval in NetworkDataContext).
 * Notification targets (Telegram chat id) stay with Admin / Engineer.
 */
export const serializeSettingsForRole = (settings: Settings, role: string) =>
  role === 'Admin' || role === 'Engineer'
    ? serializeSettings(settings)
    : {
        snmpInterval: settings.snmpInterval,
        cpuThreshold: settings.cpuThreshold,
        ramThreshold: settings.ramThreshold,
        tempThreshold: settings.tempThreshold,
        portUtilThreshold: settings.portUtilThreshold,
        vlanTrafficThresholdMbps: settings.vlanTrafficThresholdMbps,
        restricted: true as const,
      };

export const serializeSettings = (settings: Settings) => ({
  snmpInterval: settings.snmpInterval,
  pingTimeoutMs: settings.pingTimeoutMs,
  packetLossThreshold: settings.packetLossThreshold,
  cpuThreshold: settings.cpuThreshold,
  ramThreshold: settings.ramThreshold,
  tempThreshold: settings.tempThreshold,
  portUtilThreshold: settings.portUtilThreshold,
  vlanTrafficThresholdMbps: settings.vlanTrafficThresholdMbps,
  notifyAdminLogin: settings.notifyAdminLogin,
  // The bot token is a credential: whoever holds it controls the bot, so it stays
  // on the server. The UI shows whether one is stored and sends a new one to replace it.
  telegramBotTokenSet: Boolean(settings.telegramBotToken.trim()),
  telegramChatId: settings.telegramChatId,
  telegramEnabled: settings.telegramEnabled,
  telegramNotifyRecovery: settings.telegramNotifyRecovery,
  telegramMinSeverity: settings.telegramMinSeverity,
  telegramCooldownMinutes: settings.telegramCooldownMinutes,
  sessionTimeoutMinutes: settings.sessionTimeoutMinutes,
  // Never saved = the defaults; '' = the Internet check is off
  internetTargets: internetTargetsOf(settings.internetTargets).join(', '),
  backupPolicy: { lastGlobalBackup: settings.lastGlobalBackup ?? undefined },
});
