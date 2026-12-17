import { createApp } from './app.js';
import { env } from './env.js';
import { prisma, disconnectPrisma, pingDatabase, assertReplicaSet } from './prisma.js';
import { getSettings } from './services/settings.js';
import { startPoller, stopPoller } from './services/poller.js';
import { applyVlanRules } from './services/vlan-placement.js';
import { migrateLegacyVlans } from './services/vlan-owners.js';
import { startSyslogListener, stopSyslogListener } from './services/syslog-listener.js';

const main = async (): Promise<void> => {
  // Fail here rather than on the first request if MongoDB is down; under systemd the
  // service then restarts and tries again until the database is back
  await pingDatabase();
  await assertReplicaSet();
  const settings = await getSettings();

  const userCount = await prisma.user.count();
  if (userCount === 0) {
    console.warn('[boot] No user accounts exist. Run `npm run db:seed` to create the first Admin.');
  }

  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log(`[boot] NetMonitor collector listening on http://localhost:${env.port}`);
    console.log(`[boot] CORS allows: ${env.corsOrigins.join(', ')}`);
    console.log(
      `[boot] SNMP polling every ${settings.snmpInterval}s, timeout ${settings.pingTimeoutMs}ms, ` +
        `up to ${env.snmp.concurrency} devices at a time`
    );
  });

  // Places VLANs that existed before the placement rules did, and catches rule edits made offline
  // VLAN rows from before the per-switch split: give them string ids first (vlan-owners.ts)
  const migrated = await migrateLegacyVlans();
  if (migrated > 0) console.log(`[boot] Moved ${migrated} VLAN rows to the per-switch layout`);
  await applyVlanRules().catch(error => console.error('[boot] VLAN placement failed:', error));
  startPoller();
  startSyslogListener();

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[boot] ${signal} received, shutting down`);
    stopPoller();
    await stopSyslogListener();
    server.close();
    await disconnectPrisma();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // A rejected promise in a poll cycle must not take the collector down
  process.on('unhandledRejection', reason => {
    console.error('[boot] unhandled rejection:', reason);
  });
};

main().catch(async error => {
  console.error('[boot] failed to start:', error instanceof Error ? error.message : error);
  if (error instanceof Error && /no such table|does not exist/i.test(error.message)) {
    console.error('[boot] The database has no schema yet. Run: npm run setup');
  }
  await disconnectPrisma().catch(() => undefined);
  process.exit(1);
});
