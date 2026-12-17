import type { Vlan, VlanRule } from '@prisma/client';
import { prisma } from '../prisma.js';

/**
 * Where each VLAN lives (building -> floor -> room) and what it carries (PC, server,
 * AP ...), so the VLAN page can be read top-down instead of one long list.
 *
 * Three sources, strongest first:
 *   manual - a person set it on the VLAN page; nothing here overwrites it
 *   rule   - the first VlanRule (by sortOrder) whose every condition matches
 *   auto   - no rule matched: no location, purpose guessed from the name
 */

export const VLAN_PURPOSES = ['pc', 'server', 'ap', 'management', 'voice', 'other'] as const;
export type VlanPurpose = (typeof VLAN_PURPOSES)[number];

/** Guess from the name the switch or a person gave it. VLAN 99 is the faculty's management VLAN. */
export const guessPurpose = (id: number, name: string): VlanPurpose => {
  const n = name.toLowerCase();
  if (id === 99 || /mgmt|manage|admin|oob/.test(n)) return 'management';
  if (/\bap\b|wifi|wi-fi|wlan|wireless|ssid/.test(n)) return 'ap';
  if (/voice|voip|phone|sip/.test(n)) return 'voice';
  if (/srv|server|\bdc\b|datacenter|data-center|storage|nas/.test(n)) return 'server';
  if (/pc|user|data|lab|class|room|staff|student|corp|floor/.test(n)) return 'pc';
  return 'other';
};

/** Every condition the rule sets must hold; a rule with no conditions matches nothing. */
export const ruleMatches = (rule: VlanRule, vlan: Pick<Vlan, 'vlanId' | 'deviceId' | 'name' | 'subnet'>): boolean => {
  const checks: boolean[] = [];
  if (rule.vlanFrom !== null || rule.vlanTo !== null) {
    checks.push(vlan.vlanId >= (rule.vlanFrom ?? 1) && vlan.vlanId <= (rule.vlanTo ?? 4094));
  }
  // "Everything R330A routes is building 3": the same VLAN number elsewhere does not match
  if (rule.gatewayDeviceId) checks.push(vlan.deviceId === rule.gatewayDeviceId);
  if (rule.subnetPrefix.trim()) checks.push(vlan.subnet.trim().startsWith(rule.subnetPrefix.trim()));
  if (rule.nameContains.trim()) checks.push(vlan.name.toLowerCase().includes(rule.nameContains.trim().toLowerCase()));
  return checks.length > 0 && checks.every(Boolean);
};

/**
 * Re-place every VLAN not placed by hand. Run after any rule changes and whenever
 * VLANs are added or discovered. Returns how many VLANs a rule placed.
 */
export const applyVlanRules = async (): Promise<number> => {
  const [rules, vlans] = await Promise.all([
    prisma.vlanRule.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.vlan.findMany({ where: { assignedBy: { not: 'manual' } } }),
  ]);

  let placed = 0;
  const updates = vlans.map(vlan => {
    const rule = rules.find(r => ruleMatches(r, vlan));
    if (rule) placed += 1;
    const data = rule
      ? {
          assignedBy: 'rule',
          ruleId: rule.id,
          floorId: rule.floorId,
          room: rule.room,
          purpose: rule.purpose || guessPurpose(vlan.vlanId, vlan.name),
        }
      : { assignedBy: 'auto', ruleId: null, floorId: null, room: '', purpose: guessPurpose(vlan.vlanId, vlan.name) };
    const unchanged =
      vlan.assignedBy === data.assignedBy &&
      vlan.ruleId === data.ruleId &&
      vlan.floorId === data.floorId &&
      vlan.room === data.room &&
      vlan.purpose === data.purpose;
    return unchanged ? null : prisma.vlan.update({ where: { id: vlan.id }, data });
  });

  const pending = updates.filter((u): u is NonNullable<typeof u> => u !== null);
  if (pending.length > 0) await prisma.$transaction(pending);
  return placed;
};
