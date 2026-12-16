import { createHash } from 'node:crypto';
import { Client, type ClientChannel } from 'ssh2';

/**
 * Pulls `show running-config` over SSH for config backups (ทก. 2.3.8.2).
 *
 * Read-only by design: the only commands ever sent are `enable` (when the account
 * lands in user EXEC), `terminal length 0`, `terminal width 0`, `show running-config`
 * and `exit`. Nothing here changes a device.
 *
 * Cisco IOS is driven through an interactive shell rather than `exec`, because only a
 * shell keeps the session across `enable` and `terminal length 0`.
 */

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  password: string;
  enableSecret?: string | null;
  /** SHA-256 (base64) of the host key seen before; null = first login, trust and record it */
  expectedHostKey?: string | null;
  timeoutMs?: number;
}

export interface SshPullResult {
  config: string;
  /** SHA-256 (base64) of the host key the device presented */
  hostKey: string;
}

export class SshPullError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

// Old IOS 12.2 / 15.0 images (Catalyst 2960) only speak SHA-1 key exchange and CBC
// ciphers. They are appended after the modern defaults, so a newer device still
// negotiates the strong ones.
const LEGACY_ALGORITHMS = {
  kex: { append: ['diffie-hellman-group14-sha1', 'diffie-hellman-group-exchange-sha1', 'diffie-hellman-group1-sha1'] },
  cipher: { append: ['aes128-cbc', 'aes256-cbc', '3des-cbc'] },
  serverHostKey: { append: ['ssh-rsa'] },
  hmac: { append: ['hmac-sha1'] },
} as const;

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
/** A Cisco-style prompt at the very end of the output: `CSW1#`, `RTR1>`, `sw(config)#` */
const PROMPT_AT_END = /(?:^|\n)([A-Za-z0-9._\-()/:]+)([>#])\s*$/;

export const hostKeyFingerprint = (key: Buffer): string => createHash('sha256').update(key).digest('base64');

/** Turns the raw `show running-config` session output into the config text. */
export const extractRunningConfig = (raw: string, prompt: string): string => {
  const text = raw.replace(ANSI, '').replace(/\r/g, '');
  const lines = text.split('\n');
  // Start after the echoed command
  let start = lines.findIndex(l => /show running-config\s*$/.test(l));
  start = start === -1 ? 0 : start + 1;
  // Stop before the closing prompt
  let end = lines.length;
  while (end > start && (lines[end - 1].trim() === '' || lines[end - 1].trim() === prompt)) end--;
  const body = lines
    .slice(start, end)
    // "Building configuration..." and "Current configuration : 4321 bytes" change on
    // every pull without the config changing, so they are not part of the backup
    .filter(l => !/^Building configuration\.\.\.\s*$/.test(l) && !/^Current configuration\s*:/.test(l));
  while (body.length && body[0].trim() === '') body.shift();
  return body.join('\n').trimEnd();
};

const friendlyError = (err: Error & { code?: string; level?: string }): SshPullError => {
  const msg = err.message || String(err);
  if (err.code === 'ECONNREFUSED') return new SshPullError('SSH port refused the connection (is "transport input ssh" set on the vty lines?)', 'SSH_REFUSED');
  if (err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH') return new SshPullError('No route to the device', 'SSH_UNREACHABLE');
  if (err.code === 'ETIMEDOUT' || /timed out/i.test(msg)) return new SshPullError('SSH connection timed out (check the vty access-class allows this server)', 'SSH_TIMEOUT');
  if (err.level === 'client-authentication' || /authentication methods failed/i.test(msg)) {
    return new SshPullError('SSH login failed: wrong username or password', 'SSH_AUTH');
  }
  if (/handshake failed|no matching/i.test(msg)) return new SshPullError(`SSH handshake failed: ${msg}`, 'SSH_HANDSHAKE');
  return new SshPullError(`SSH error: ${msg}`, 'SSH_ERROR');
};

export const pullRunningConfig = (target: SshTarget): Promise<SshPullResult> =>
  new Promise((resolve, reject) => {
    const timeoutMs = target.timeoutMs ?? 30_000;
    const conn = new Client();
    let seenHostKey = '';
    let settled = false;
    let hostKeyMismatch = false;

    const finish = (err: SshPullError | null, result?: SshPullResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(overall);
      conn.end();
      if (err) reject(err);
      else resolve(result!);
    };

    const overall = setTimeout(
      () => finish(new SshPullError(`No complete running-config within ${Math.round(timeoutMs / 1000)} s`, 'SSH_NO_CONFIG')),
      timeoutMs
    );

    conn.on('ready', () => {
      conn.shell({ term: 'vt100', cols: 200, rows: 24 }, (err, stream: ClientChannel) => {
        if (err) return finish(friendlyError(err));
        runSession(stream);
      });
    });

    const runSession = (stream: ClientChannel) => {
      let buffer = '';
      let prompt = '';
      let step: 'login' | 'enable' | 'enable-password' | 'length' | 'width' | 'show' | 'done' = 'login';
      let showFrom = 0;

      const send = (line: string) => stream.write(`${line}\n`);

      const onData = () => {
        const clean = buffer.replace(ANSI, '').replace(/\r/g, '');
        if (step === 'enable-password') {
          if (/Password:\s*$/i.test(clean)) {
            step = 'enable';
            buffer = '';
            send(target.enableSecret ?? '');
          }
          return;
        }
        const m = PROMPT_AT_END.exec(clean);
        if (!m) return;
        const [, name, mode] = m;

        switch (step) {
          case 'login':
          case 'enable':
            if (mode === '>') {
              if (step === 'enable' || !target.enableSecret) {
                return finish(
                  new SshPullError(
                    step === 'enable'
                      ? 'Enable secret was rejected'
                      : 'The SSH account is not privileged (prompt ">"): set an enable secret or use a privilege 15 account',
                    'SSH_NOT_PRIVILEGED'
                  )
                );
              }
              step = 'enable-password';
              buffer = '';
              send('enable');
              return;
            }
            prompt = `${name}#`;
            step = 'length';
            buffer = '';
            send('terminal length 0');
            return;
          case 'length':
            step = 'width';
            buffer = '';
            send('terminal width 0');
            return;
          case 'width':
            step = 'show';
            buffer = '';
            showFrom = 0;
            send('show running-config');
            return;
          case 'show': {
            // Only the prompt we logged in at ends the output; a "#" inside a banner does not
            if (!clean.endsWith(prompt) && !clean.trimEnd().endsWith(prompt)) return;
            const out = clean.slice(showFrom);
            if (/% ?(Invalid input|Authorization failed|Command authorization failed)/i.test(out)) {
              return finish(new SshPullError('The device refused "show running-config" for this account', 'SSH_DENIED'));
            }
            const config = extractRunningConfig(out, prompt);
            if (!/\bend\s*$/.test(config) || config.length < 20) {
              return; // still streaming: the config always closes with "end"
            }
            step = 'done';
            send('exit');
            return finish(null, { config, hostKey: seenHostKey });
          }
          default:
            return;
        }
      };

      stream.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        onData();
      });
      stream.stderr.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
      });
      stream.on('close', () => {
        if (!settled) finish(new SshPullError('The device closed the SSH session before the config was complete', 'SSH_CLOSED'));
      });
      // Some IOS images print the prompt only after a keypress
      setTimeout(() => {
        if (step === 'login' && !settled) send('');
      }, 1500);
    };

    conn.on('error', err => {
      if (hostKeyMismatch) {
        return finish(
          new SshPullError(
            'The device presented a different SSH host key than before. Refused to log in. ' +
              'If the device was replaced or its key regenerated, clear the stored host key in the device SSH settings.',
            'SSH_HOSTKEY_CHANGED'
          )
        );
      }
      finish(friendlyError(err));
    });

    conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, reply) => {
      reply(prompts.map(() => target.password));
    });

    try {
      conn.connect({
        host: target.host,
        port: target.port,
        username: target.username,
        password: target.password,
        tryKeyboard: true,
        readyTimeout: Math.min(15_000, timeoutMs),
        algorithms: LEGACY_ALGORITHMS as never,
        hostVerifier: (key: Buffer) => {
          seenHostKey = hostKeyFingerprint(key);
          if (target.expectedHostKey && target.expectedHostKey !== seenHostKey) {
            hostKeyMismatch = true;
            return false;
          }
          return true;
        },
      });
    } catch (err) {
      finish(friendlyError(err as Error));
    }
  });
