/**
 * MongoDB for development, without installing MongoDB on the machine.
 *
 * Starts a one-node replica set (NetMonitor writes in transactions, which MongoDB only
 * allows on a replica set) on 127.0.0.1:27017, with its data kept in server/.mongo-data
 * so it survives restarts. The mongod binary is downloaded once by mongodb-memory-server
 * into its cache. Production uses a real MongoDB service instead (docs/deploy-vm1.md).
 *
 *   cd server && npm run mongo:dev        (leave it running, then `npm run dev` in another terminal)
 *
 * DATABASE_URL for this: mongodb://127.0.0.1:27017/netmonitor?replicaSet=rs0&directConnection=true
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(SERVER_DIR, '.mongo-data');
const PORT = Number(process.env.MONGO_PORT || 27017);
export const MONGO_VERSION = '8.0.4';

mkdirSync(DATA, { recursive: true });

const rs = await MongoMemoryReplSet.create({
  binary: { version: MONGO_VERSION },
  replSet: { name: 'rs0', count: 1, storageEngine: 'wiredTiger' },
  instanceOpts: [{ port: PORT, dbPath: DATA, storageEngine: 'wiredTiger', ip: '127.0.0.1' }],
});

console.log(`[mongo] MongoDB ${MONGO_VERSION} replica set rs0 on 127.0.0.1:${PORT}, data in ${DATA}`);
console.log(`[mongo] DATABASE_URL="mongodb://127.0.0.1:${PORT}/netmonitor?replicaSet=rs0&directConnection=true"`);
console.log('[mongo] Ctrl+C to stop (data is kept)');

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  console.log('[mongo] stopping');
  await rs.stop({ doCleanup: false, force: false });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
