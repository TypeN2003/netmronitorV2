/**
 * Throw-away MongoDB for the self-contained test scripts (icmp-check, monitoring-path-check).
 * A one-node replica set on a free port: NetMonitor needs a replica set for transactions.
 * It never touches the dev database on :27017 and is deleted when stopped.
 */
import { MongoMemoryReplSet } from 'mongodb-memory-server';

export const MONGO_VERSION = '8.0.4';

export const startTestMongo = async (dbName) => {
  const rs = await MongoMemoryReplSet.create({
    binary: { version: MONGO_VERSION },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  return {
    url: rs.getUri(dbName),
    stop: () => rs.stop({ doCleanup: true, force: true }),
  };
};
