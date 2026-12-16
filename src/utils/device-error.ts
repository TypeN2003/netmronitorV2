/**
 * Device.lastError is written by the poller in English. The one message that is ours,
 * "Agent did not report: temp, neighbors" (pollDevice's `missing` list), is rebuilt here
 * in the current language. Anything else is the SNMP library's own error text and is
 * shown as-is, since that is what you would search for when troubleshooting.
 */
const MISSING_PREFIX = 'Agent did not report: ';

const MISSING_KEYS: Record<string, string> = {
  cpu: 'missingCpu',
  ram: 'missingRam',
  temp: 'missingTemp',
  neighbors: 'missingNeighbors',
};

export const describeDeviceError = (lastError: string, t: (key: string) => string): string => {
  if (!lastError.startsWith(MISSING_PREFIX)) return lastError;
  const items = lastError
    .slice(MISSING_PREFIX.length)
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => (MISSING_KEYS[item] ? t(MISSING_KEYS[item]) : item));
  return t('agentMissing').replace('{items}', items.join(', '));
};
