/**
 * The only place the frontend talks to the collector.
 *
 * Base URL: `VITE_API_URL` if set, otherwise `/api`, which the Vite dev server
 * proxies to http://localhost:4000 (see vite.config.ts). In production, serve the
 * built frontend behind the same origin as the API and `/api` keeps working.
 */
import type {
  AccessPoint,
  ClientSession,
  ConfigBackup,
  ConfigTemplate,
  DeviceStatusReason,
  DeviceType,
  FloorPlan,
  IncidentAlert,
  NetworkDevice,
  PortInfo,
  Role,
  SnmpProbeResult,
  SystemSettings,
  SyslogEntry,
  TelemetryHistory,
  TelemetryStatus,
  TopPortRow,
  TopologyLink,
  TopologyNode,
  User,
  UserPermissions,
  VlanInfo,
  VlanPurpose,
  VlanRule,
} from '../types';

const BASE = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') || '/api';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string = 'ERROR',
    readonly details?: Array<{ field: string; message: string }>
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** True when the session is gone and the user has to sign in again. */
  get isAuthFailure(): boolean {
    return this.status === 401;
  }
}

// ---------------------------------------------------------------- token

let authToken: string | null = null;
let onUnauthorized: ((reason?: 'idle_timeout') => void) | null = null;

export const setAuthToken = (token: string | null): void => {
  authToken = token;
};

export const getAuthToken = (): string | null => authToken;

/** AuthContext registers a callback here so an expired token logs the user out once. */
export const setUnauthorizedHandler = (handler: ((reason?: 'idle_timeout') => void) | null): void => {
  onUnauthorized = handler;
};

// ---------------------------------------------------------------- request

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  /** Skip the global logout on 401 — used by the login call itself. */
  allowUnauthorized?: boolean;
  signal?: AbortSignal;
}

const request = async <T>(path: string, options: RequestOptions = {}): Promise<T> => {
  const { method = 'GET', body, allowUnauthorized, signal } = options;

  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    // fetch only rejects when the request never reached the server
    throw new ApiError(
      0,
      'Cannot reach the NetMonitor collector. Check that the server is running and that VITE_API_URL is correct.',
      'NETWORK'
    );
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: text };
    }
  }

  if (!response.ok) {
    const data = (payload ?? {}) as { error?: string; code?: string; details?: Array<{ field: string; message: string }> };
    if (response.status === 401 && !allowUnauthorized) {
      onUnauthorized?.(data.code === 'SESSION_IDLE' ? 'idle_timeout' : undefined);
    }
    throw new ApiError(
      response.status,
      data.error || `Request failed with status ${response.status}`,
      data.code || 'ERROR',
      data.details
    );
  }

  return payload as T;
};

// ---------------------------------------------------------------- payload shapes

export interface LoginResponse {
  token: string;
  user: User;
}

export interface RegisterResponse extends LoginResponse {
  assignedRole: Role;
}

export interface BootstrapResponse {
  serverTime: string;
  devices: NetworkDevice[];
  portsByDevice: Record<string, PortInfo[]>;
  vlans: VlanInfo[];
  accessPoints: AccessPoint[];
  floors: FloorPlan[];
  /** Empty for Viewers, like the other operator-only lists */
  configTemplates: ConfigTemplate[];
  vlanRules: VlanRule[];
  clients: ClientSession[];
  topologyNodes: TopologyNode[];
  topologyLinks: TopologyLink[];
  alerts: IncidentAlert[];
  syslogs: SyslogEntry[];
  backups: ConfigBackup[];
  settings: SystemSettings;
}

export interface PollCycleSummary {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  polled: number;
  reachable: number;
  failed: number;
  skipped: number;
  /** error / responseMs are left out for Viewer (device detail, ทก. 2.3.6.2.3). */
  devices: Array<{ id: string; name: string; ip: string; ok: boolean; error?: string; responseMs?: number }>;
}

/** GET /api/devices/:id/status: the last cycle's ICMP + SNMP outcome, read from the database. */
export interface DeviceStatusResponse {
  id: string;
  name: string;
  ip: string;
  status: NetworkDevice['status'];
  /** null = not polled since the ICMP probe was added */
  statusReason: DeviceStatusReason | null;
  /** rttMs is Admin / Engineer only; a Viewer's response has no rttMs (ทก. 2.3.6.2.3) */
  icmp: { alive: boolean | null; rttMs?: number | null };
  snmp: { ok: boolean | null; rttMs?: number | null };
  lastSeen: string;
  lastPolledAt: string | null;
  /** Admin / Engineer only */
  lastError?: string | null;
}

/** Fields accepted when registering or editing a device. */
/** A device found by network discovery (POST /api/topology/discover) that is not registered yet. */
export interface DiscoveredDevice {
  ip: string;
  name: string;
  status: 'reachable' | 'unreachable' | 'no_ip';
  depth: number;
  vendor: string;
  model: string;
  sysDescr: string;
  suggestedType: DeviceType;
  credentialsFromDeviceId: string;
  credentialsFromName: string;
  links: Array<{ fromName: string; fromIp: string; localPort: string; remotePort: string }>;
  error?: string;
}

export interface DiscoveryResult {
  scanned: number;
  durationMs: number;
  devices: DiscoveredDevice[];
}

export interface DeviceInput {
  name: string;
  ip: string;
  type: DeviceType;
  mac?: string;
  vendor?: string;
  model?: string;
  location?: string;
  rack?: string;
  assetNumber?: string;
  firmware?: string;
  config?: string;
  pollEnabled?: boolean;
  snmpVersion?: '2c' | '3';
  snmpPort?: number;
  snmpCommunity?: string;
  snmpWriteCommunity?: string;
  snmpV3User?: string;
  snmpV3SecurityLevel?: 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
  snmpV3AuthProtocol?: 'md5' | 'sha' | 'sha224' | 'sha256' | 'sha384' | 'sha512';
  snmpV3AuthKey?: string;
  snmpV3PrivProtocol?: 'des' | 'aes' | 'aes256b' | 'aes256r';
  snmpV3PrivKey?: string;
  snmpV3Context?: string;
  // SSH login for config pulls (ทก. 2.3.8.2); empty password / enable secret = keep stored
  sshUsername?: string;
  sshPassword?: string;
  sshPort?: number;
  sshEnableSecret?: string;
  sshHostKeyReset?: boolean;
}

export type SnmpCredentials = Pick<
  DeviceInput,
  | 'snmpVersion'
  | 'snmpPort'
  | 'snmpCommunity'
  | 'snmpV3User'
  | 'snmpV3SecurityLevel'
  | 'snmpV3AuthProtocol'
  | 'snmpV3AuthKey'
  | 'snmpV3PrivProtocol'
  | 'snmpV3PrivKey'
  | 'snmpV3Context'
>;

/** Fields accepted when adding or editing an access point. Up/Down is an ICMP ping, so only the IP is needed. */
export interface AccessPointInput {
  name: string;
  ip: string;
  mac?: string;
  model?: string;
  location?: string;
  assetNumber?: string;
  floorId?: string | null;
  x?: number | null;
  y?: number | null;
  pollEnabled?: boolean;
}

export interface ApProbe {
  up: boolean;
  responseMs: number;
  error?: string;
}

/** Where a VLAN lives; null floorId clears it */
export interface VlanPlacementInput {
  floorId?: string | null;
  room?: string;
  purpose?: VlanPurpose;
}

export interface VlanRuleInput {
  name: string;
  sortOrder?: number;
  vlanFrom?: number | null;
  vlanTo?: number | null;
  subnetPrefix?: string;
  nameContains?: string;
  gatewayDeviceId?: string | null;
  floorId?: string | null;
  room?: string;
  purpose?: VlanPurpose | '';
}

export type ConfigTemplateInput = Pick<ConfigTemplate, 'name' | 'content'> &
  Partial<Pick<ConfigTemplate, 'description' | 'deviceType' | 'vendor' | 'format'>>;

export interface TopologyPlacement {
  parentNodeId: string | null;
  linkType: TopologyLink['linkType'];
  addNode?: boolean;
}

// ---------------------------------------------------------------- endpoints

export const api = {
  health: () => request<{ status: string; serverTime: string; pollerEnabled: boolean }>('/health'),

  bootstrap: (signal?: AbortSignal) => request<BootstrapResponse>('/bootstrap', { signal }),

  auth: {
    login: (identifier: string, password: string) =>
      request<LoginResponse>('/auth/login', {
        method: 'POST',
        body: { identifier, password },
        allowUnauthorized: true,
      }),

    /** Mails a 6-digit code to the address before sign-up (ทก. 2.3.6.1). */
    sendRegisterCode: (email: string) =>
      request<{ success: true; verificationRequired: boolean }>('/auth/register/send-code', {
        method: 'POST',
        body: { email },
        allowUnauthorized: true,
      }),

    register: (name: string, email: string, password: string, department?: string, code?: string) =>
      request<RegisterResponse>('/auth/register', {
        method: 'POST',
        body: { name, email, password, department, code },
        allowUnauthorized: true,
      }),

    me: () => request<{ user: User }>('/auth/me', { allowUnauthorized: true }),

    /** Tells the server someone is using the page; answers with the idle timeout. */
    activity: () => request<{ idleTimeoutMinutes: number }>('/auth/activity', { method: 'POST' }),

    changePassword: (currentPassword: string, newPassword: string) =>
      request<{ success: true }>('/auth/change-password', {
        method: 'POST',
        body: { currentPassword, newPassword },
        // A wrong current password answers 401; that must show an error, not sign the user out
        allowUnauthorized: true,
      }),

    forgotPassword: (email: string) =>
      request<{ success: true }>('/auth/forgot-password', {
        method: 'POST',
        body: { email },
        allowUnauthorized: true,
      }),

    resetPassword: (email: string, otp: string, newPassword: string) =>
      request<{ success: true }>('/auth/reset-password', {
        method: 'POST',
        body: { email, otp, newPassword },
        allowUnauthorized: true,
      }),
  },

  users: {
    list: () => request<User[]>('/users'),
    create: (input: {
      name: string;
      email: string;
      password: string;
      role: Role;
      department?: string;
      status?: 'Active' | 'Suspended';
      permissions?: Partial<UserPermissions>;
    }) => request<User>('/users', { method: 'POST', body: input }),
    update: (
      id: string,
      input: {
        role?: Role;
        status?: 'Active' | 'Suspended';
        department?: string;
        name?: string;
        password?: string;
        permissions?: Partial<UserPermissions>;
      }
    ) => request<User>(`/users/${id}`, { method: 'PATCH', body: input }),
  },

  devices: {
    list: () => request<NetworkDevice[]>('/devices'),
    get: (id: string) => request<NetworkDevice>(`/devices/${id}`),
    /** Last cycle's ICMP + SNMP result. Any role; never triggers a poll. */
    status: (id: string) => request<DeviceStatusResponse>(`/devices/${id}/status`),
    /** copySnmpFromDeviceId: reuse a registered device's SNMP credentials (network discovery). */
    create: (input: DeviceInput & { topology?: TopologyPlacement; copySnmpFromDeviceId?: string }) =>
      request<NetworkDevice>('/devices', { method: 'POST', body: input }),
    update: (id: string, input: Partial<DeviceInput>) =>
      request<NetworkDevice>(`/devices/${id}`, { method: 'PATCH', body: input }),
    remove: (id: string) => request<{ success: true }>(`/devices/${id}`, { method: 'DELETE' }),
    /** Probe an address with the given credentials before saving them. */
    testSnmp: (input: SnmpCredentials & { ip: string; withPorts?: boolean }) =>
      request<SnmpProbeResult>('/devices/test-snmp', { method: 'POST', body: input }),
    poll: (id: string) =>
      request<{ summary: PollCycleSummary; device: NetworkDevice | null }>(`/devices/${id}/poll`, {
        method: 'POST',
      }),
  },

  ports: {
    all: () => request<Record<string, PortInfo[]>>('/ports'),
    forDevice: (deviceId: string) => request<PortInfo[]>(`/ports/${deviceId}`),
    /** Writes ifAdminStatus on the real device. Needs a write credential. */
    setAdmin: (deviceId: string, portId: number, adminUp: boolean) =>
      request<PortInfo>(`/ports/${deviceId}/${portId}/admin`, { method: 'POST', body: { adminUp } }),
    /** Moves an access port to another VLAN with an SNMP SET. Needs a write credential. */
    setVlan: (deviceId: string, portId: number, vlan: number) =>
      request<PortInfo>(`/ports/${deviceId}/${portId}/vlan`, { method: 'POST', body: { vlan } }),
    setMonitored: (deviceId: string, portId: number, monitored: boolean) =>
      request<PortInfo>(`/ports/${deviceId}/${portId}/monitored`, { method: 'PATCH', body: { monitored } }),
    /** Marks a port broken by hand (or clears the mark); stored on the server only, no SNMP */
    setManualFault: (deviceId: string, portId: number, manualFault: boolean, note?: string) =>
      request<PortInfo>(`/ports/${deviceId}/${portId}/manual-fault`, { method: 'PATCH', body: { manualFault, note } }),
  },

  vlans: {
    list: () => request<VlanInfo[]>('/vlans'),
    create: (input: {
      vlanId: number;
      /** gateway switch; null = not tied to one switch */
      deviceId?: string | null;
      name: string;
      subnet?: string;
      gateway?: string;
      dhcpTotal?: number;
      dhcpUsed?: number;
      description?: string;
    } & VlanPlacementInput) => request<VlanInfo>('/vlans', { method: 'POST', body: input }),
    update: (
      id: string,
      input: Partial<Pick<VlanInfo, 'name' | 'subnet' | 'gateway' | 'description' | 'dhcpTotal' | 'dhcpUsed'>> &
        VlanPlacementInput & { useRules?: boolean }
    ) => request<VlanInfo>(`/vlans/${encodeURIComponent(id)}`, { method: 'PATCH', body: input }),
    rules: () => request<VlanRule[]>('/vlans/rules'),
    createRule: (input: VlanRuleInput) =>
      request<{ rule: VlanRule; placed: number }>('/vlans/rules', { method: 'POST', body: input }),
    updateRule: (id: string, input: Partial<VlanRuleInput>) =>
      request<{ rule: VlanRule; placed: number }>(`/vlans/rules/${id}`, { method: 'PATCH', body: input }),
    removeRule: (id: string) => request<{ success: true }>(`/vlans/rules/${id}`, { method: 'DELETE' }),
    applyRules: () => request<{ placed: number }>('/vlans/rules/apply', { method: 'POST' }),
    remove: (id: string) => request<{ success: true }>(`/vlans/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  },

  topology: {
    get: () => request<{ nodes: TopologyNode[]; links: TopologyLink[] }>('/topology'),
    addNode: (input: Omit<TopologyNode, 'id'>) =>
      request<TopologyNode>('/topology/nodes', { method: 'POST', body: input }),
    updateNode: (
      id: string,
      input: Partial<Pick<TopologyNode, 'label' | 'x' | 'y' | 'isCollapsed' | 'tier' | 'type'>>
    ) => request<TopologyNode>(`/topology/nodes/${id}`, { method: 'PATCH', body: input }),
    removeNode: (id: string) => request<{ success: true }>(`/topology/nodes/${id}`, { method: 'DELETE' }),
    saveLayout: (nodes: Array<{ id: string; x: number; y: number; isCollapsed?: boolean }>) =>
      request<{ nodes: TopologyNode[] }>('/topology/layout', { method: 'PUT', body: { nodes } }),
    /** Every node into its layer row, centred, children under their parent */
    autoLayout: () => request<{ nodes: TopologyNode[] }>('/topology/auto-layout', { method: 'POST' }),
    /** Follow LLDP/CDP neighbours out from the registered devices; registers nothing. */
    discover: (input: { maxDepth?: number; seedDeviceIds?: string[] }) =>
      request<DiscoveryResult>('/topology/discover', { method: 'POST', body: input }),
    addLink: (
      source: string,
      target: string,
      linkType: TopologyLink['linkType'],
      ports: { sourcePort?: string; targetPort?: string } = {}
    ) => request<TopologyLink>('/topology/links', { method: 'POST', body: { source, target, linkType, ...ports } }),
    updateLink: (
      id: string,
      input: {
      linkType?: TopologyLink['linkType'];
      sourcePort?: string;
      targetPort?: string;
      route?: TopologyLink['route'];
      points?: TopologyLink['points'];
      members?: number;
    }
    ) => request<TopologyLink>(`/topology/links/${id}`, { method: 'PATCH', body: input }),
    removeLink: (id: string) => request<{ success: true }>(`/topology/links/${id}`, { method: 'DELETE' }),
  },

  alerts: {
    list: () => request<IncidentAlert[]>('/alerts'),
    acknowledge: (id: string, note: string) =>
      request<IncidentAlert>(`/alerts/${id}/acknowledge`, { method: 'POST', body: { note } }),
    resolve: (id: string, note?: string) =>
      request<IncidentAlert>(`/alerts/${id}/resolve`, { method: 'POST', body: { note } }),
    addNote: (id: string, note: string) =>
      request<IncidentAlert>(`/alerts/${id}/notes`, { method: 'POST', body: { note } }),
  },

  syslogs: {
    list: (params: { limit?: number; severity?: string; host?: string; q?: string } = {}) => {
      const query = new URLSearchParams();
      if (params.limit) query.set('limit', String(params.limit));
      if (params.severity) query.set('severity', params.severity);
      if (params.host) query.set('host', params.host);
      if (params.q) query.set('q', params.q);
      const suffix = query.toString();
      return request<SyslogEntry[]>(`/syslogs${suffix ? `?${suffix}` : ''}`);
    },
  },

  backups: {
    list: () => request<ConfigBackup[]>('/backups'),
    create: (input: {
      deviceId: string;
      versionTag: string;
      triggerType?: 'manual' | 'scheduled' | 'pre-change';
      notes?: string;
      configContent?: string;
    }) => request<ConfigBackup>('/backups', { method: 'POST', body: input }),
    /** Reads `show running-config` from the device over SSH and archives it */
    pull: (input: { deviceId: string; versionTag?: string; notes?: string }) =>
      request<ConfigBackup & { unchanged: boolean }>('/backups/pull', { method: 'POST', body: input }),
    restore: (id: string) =>
      request<{ success: true; appliedToDevice: boolean; message: string }>(`/backups/${id}/restore`, {
        method: 'POST',
      }),
    remove: (id: string) => request<{ success: true }>(`/backups/${id}`, { method: 'DELETE' }),
  },

  settings: {
    get: () => request<SystemSettings>('/settings'),
    /**
     * Really sends a Telegram message and reports what Telegram said. Answers 200
     * even when Telegram refuses, with `ok: false` and the reason.
     */
    testTelegram: (input: { telegramBotToken?: string; telegramChatId?: string } = {}) =>
      request<{ ok: boolean; error?: string; hint?: string }>('/settings/test-telegram', {
        method: 'POST',
        body: input,
      }),

    update: (
      input: Partial<Omit<SystemSettings, 'backupPolicy'>> & { lastGlobalBackup?: string }
    ) => request<SystemSettings>('/settings', { method: 'PATCH', body: input }),
  },

  telemetry: {
    refresh: () => request<PollCycleSummary>('/telemetry/refresh', { method: 'POST' }),
    status: () => request<TelemetryStatus>('/telemetry/status'),
    history: (params: { hours?: number; points?: number; deviceId?: string } = {}) => {
      const query = new URLSearchParams();
      if (params.hours) query.set('hours', String(params.hours));
      if (params.points) query.set('points', String(params.points));
      if (params.deviceId) query.set('deviceId', params.deviceId);
      const suffix = query.toString();
      return request<TelemetryHistory>(`/telemetry/history${suffix ? `?${suffix}` : ''}`);
    },
    topPorts: (limit = 5) => request<TopPortRow[]>(`/telemetry/top-ports?limit=${limit}`),
  },

  wireless: {
    accessPoints: () => request<AccessPoint[]>('/wireless/access-points'),
    clients: () => request<ClientSession[]>('/wireless/clients'),
    floors: () => request<FloorPlan[]>('/wireless/floors'),
    floorImage: (id: string) => request<{ imageData: string | null }>(`/wireless/floors/${id}/image`),
    createFloor: (input: { building: string; name: string; sortOrder?: number; imageData?: string | null }) =>
      request<FloorPlan>('/wireless/floors', { method: 'POST', body: input }),
    updateFloor: (
      id: string,
      input: Partial<{ building: string; name: string; sortOrder: number; imageData: string | null }>
    ) => request<FloorPlan>(`/wireless/floors/${id}`, { method: 'PATCH', body: input }),
    removeFloor: (id: string) => request<{ success: true }>(`/wireless/floors/${id}`, { method: 'DELETE' }),
    testPing: (ip: string) => request<ApProbe>('/wireless/access-points/test-ping', { method: 'POST', body: { ip } }),
    createAccessPoint: (input: AccessPointInput) =>
      request<AccessPoint>('/wireless/access-points', { method: 'POST', body: input }),
    updateAccessPoint: (id: string, input: Partial<AccessPointInput>) =>
      request<AccessPoint>(`/wireless/access-points/${id}`, { method: 'PATCH', body: input }),
    probe: (id: string) =>
      request<{ probe: ApProbe; accessPoint: AccessPoint }>(`/wireless/access-points/${id}/probe`, { method: 'POST' }),
    removeAccessPoint: (id: string) =>
      request<{ success: true }>(`/wireless/access-points/${id}`, { method: 'DELETE' }),
  },

  templates: {
    list: () => request<ConfigTemplate[]>('/templates'),
    create: (input: ConfigTemplateInput) => request<ConfigTemplate>('/templates', { method: 'POST', body: input }),
    update: (id: string, input: Partial<ConfigTemplateInput>) =>
      request<ConfigTemplate>(`/templates/${id}`, { method: 'PATCH', body: input }),
    remove: (id: string) => request<{ success: true }>(`/templates/${id}`, { method: 'DELETE' }),
  },
};

// ---------------------------------------------------------------- server-sent events

export type StreamEvent =
  | { type: 'hello'; at: string; user?: string }
  | { type: 'telemetry'; at: string; polled: number; reachable: number; failed: number }
  | { type: 'alert'; at: string; alertId: string; severity: string; deviceName: string; message: string }
  | { type: 'device'; at: string; deviceId: string; action: 'created' | 'updated' | 'deleted' }
  | { type: 'syslog'; at: string; host: string; severity: string; message: string }
  | { type: 'settings'; at: string }
  | { type: 'wireless'; at: string }
  // Sent by the server heartbeat right before it closes the stream (ทก. 2.3.6.2.3)
  | { type: 'session'; at: string; reason: SessionEndReason };

/** Why the server closed the event stream for this account. */
export type SessionEndReason = 'account_deleted' | 'account_suspended' | 'role_changed' | 'idle_timeout';

/**
 * Subscribe to collector events so the UI updates the moment a poll finishes.
 *
 * EventSource cannot set an Authorization header, so the token rides in the query
 * string — the same token already in browser storage, over the same origin.
 * Returns an unsubscribe function. The browser reconnects on its own if the
 * connection drops, so the UI keeps its interval refresh as a safety net.
 */
export const subscribeToEvents = (
  token: string,
  onEvent: (event: StreamEvent) => void,
  onError?: (closedForGood: boolean) => void
): (() => void) => {
  const source = new EventSource(`${BASE}/stream?token=${encodeURIComponent(token)}`);

  source.onmessage = message => {
    let event: StreamEvent;
    try {
      event = JSON.parse(message.data) as StreamEvent;
    } catch {
      // ignore a malformed frame rather than tearing down the stream
      return;
    }
    // The server ends the stream after a session event. Close our side first, or
    // EventSource would reconnect on its own and keep retrying with a stale session.
    if (event.type === 'session') source.close();
    onEvent(event);
  };
  // readyState CLOSED = the browser gave up (an HTTP error such as 401 / 403 / 502)
  // and will not reconnect; anything else is a transient drop it retries itself.
  source.onerror = () => onError?.(source.readyState === EventSource.CLOSED);

  return () => source.close();
};
