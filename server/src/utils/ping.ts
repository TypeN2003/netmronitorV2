import { execFile } from 'node:child_process';

export interface PingResult {
  alive: boolean;
  /** Round-trip time reported by ping, in ms */
  rttMs: number;
  error?: string;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/**
 * One ICMP echo through the operating system's own `ping`.
 *
 * Raw ICMP sockets need root / Administrator, but the system ping is already allowed
 * to send them, so the collector can stay an ordinary user on both Windows (dev) and
 * Ubuntu (production). The address is validated first and passed as an argument, never
 * through a shell.
 */
export const ping = (ip: string, timeoutMs: number): Promise<PingResult> => {
  if (!IPV4.test(ip)) return Promise.resolve({ alive: false, rttMs: 0, error: `Not an IPv4 address: ${ip}` });

  const windows = process.platform === 'win32';
  const waitMs = Math.max(200, Math.round(timeoutMs));
  const args = windows
    ? ['-n', '1', '-w', String(waitMs), ip]
    : ['-c', '1', '-W', String(Math.max(1, Math.ceil(waitMs / 1000))), ip];
  const started = Date.now();

  return new Promise(resolve => {
    execFile('ping', args, { timeout: waitMs + 3000, windowsHide: true }, (error, stdout) => {
      const output = String(stdout ?? '');
      // Windows answers "Destination host unreachable" with exit code 0, so look for a
      // real echo reply (it carries a TTL) instead of trusting the exit code alone
      const replied = /ttl=/i.test(output) && !/unreachable|timed out/i.test(output);
      if (replied) {
        const time = /time[=<]\s*([\d.]+)\s*ms/i.exec(output)?.[1];
        resolve({ alive: true, rttMs: time ? Number(time) : Date.now() - started });
        return;
      }
      const reason = /unreachable/i.test(output)
        ? 'Destination host unreachable'
        : error && (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'The ping command is not installed on the server'
          : `No ICMP echo reply within ${waitMs} ms`;
      resolve({ alive: false, rttMs: 0, error: reason });
    });
  });
};
