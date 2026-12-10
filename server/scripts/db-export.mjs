/**
 * Dumps the whole NetMonitor database (DATABASE_URL) to one JSON file, for moving it to
 * another machine or keeping a copy. No mongodump needed. Restore with db-import.mjs.
 *
 *   cd server && node scripts/db-export.mjs ../netmonitor-export.json
 *
 * The file holds credentials (SNMP communities, SSH passwords, bot token) in plain text:
 * treat it like the database itself. BigInt values are written as {"$bigint": "..."}.
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { PrismaClient, Prisma } from '@prisma/client';

const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/db-export.mjs <file.json>');
  process.exit(2);
}

const prisma = new PrismaClient();
const delegate = name => prisma[name.charAt(0).toLowerCase() + name.slice(1)];

try {
  const dump = { format: 'netmonitor-export/1', exportedAt: new Date().toISOString(), models: {} };
  for (const model of Prisma.dmmf.datamodel.models) {
    const rows = await delegate(model.name).findMany();
    dump.models[model.name] = rows;
    console.log(`[export] ${model.name.padEnd(16)} ${String(rows.length).padStart(6)}`);
  }
  writeFileSync(out, JSON.stringify(dump, (_k, v) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v)));
  console.log(`[export] written to ${out}`);
} finally {
  await prisma.$disconnect();
}
