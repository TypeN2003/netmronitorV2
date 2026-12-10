import { PrismaClient } from '@prisma/client';

export const prisma = new PrismaClient({
  log: process.env.PRISMA_LOG === 'true' ? ['query', 'warn', 'error'] : ['warn', 'error'],
});

export const disconnectPrisma = async (): Promise<void> => {
  await prisma.$disconnect();
};

/** Round trip to MongoDB; throws when the database is down or the URL is wrong. */
export const pingDatabase = async (): Promise<void> => {
  await prisma.$runCommandRaw({ ping: 1 });
};

/**
 * The poller and the topology editor write in transactions, which MongoDB only allows on
 * a replica set. A standalone mongod would accept reads and fail at the first poll, so
 * say so at boot instead.
 */
export const assertReplicaSet = async (): Promise<void> => {
  const hello = (await prisma.$runCommandRaw({ hello: 1 })) as { setName?: string };
  if (!hello.setName) {
    throw new Error(
      'MongoDB is running as a standalone server. NetMonitor needs a replica set (one node is enough): ' +
        'set replication.replSetName in mongod.conf, run rs.initiate(), and add ?replicaSet=<name> to DATABASE_URL.'
    );
  }
};
