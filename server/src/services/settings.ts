import type { Settings } from '@prisma/client';
import { prisma } from '../prisma.js';
import { env } from '../env.js';

/**
 * There is exactly one settings row; create it on first read.
 *
 * CPU/RAM thresholds start from CPU_ALERT_THRESHOLD / RAM_ALERT_THRESHOLD in .env,
 * after that the Settings page owns them.
 */
export const getSettings = async (): Promise<Settings> => {
  const existing = await prisma.settings.findUnique({ where: { id: 1 } });
  if (existing) return existing;
  return prisma.settings.create({
    data: { id: 1, cpuThreshold: env.cpuThreshold, ramThreshold: env.ramThreshold },
  });
};
