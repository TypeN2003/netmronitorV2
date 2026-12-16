/**
 * Which devices the SSH config pull (ทก. 2.3.8.2) can work with.
 *
 * The pull sends Cisco IOS commands (`terminal length 0`, `show running-config`), so
 * a Linux server or a FortiGate logs in fine and then never answers with a config,
 * leaving the user waiting for the 30 s timeout. Refuse those up front instead.
 * A vendor nobody has detected yet ("Unknown", e.g. SNMP never answered) is allowed:
 * it is usually a switch added from its config file.
 */
export const sshPullSupported = (device: { type: string; vendor: string | null }): boolean => {
  if (device.type === 'Server') return false;
  const vendor = (device.vendor ?? '').trim();
  return vendor === '' || vendor === 'Unknown' || /cisco/i.test(vendor);
};
