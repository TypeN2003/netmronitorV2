/**
 * Loads a file made by db-export.mjs into the database in DATABASE_URL.
 *
 *   cd server
 *   node scripts/db-import.mjs ../netmonitor-export.json            # refuses if users already exist
 *   node scripts/db-import.mjs ../netmonitor-export.json --replace  # empties every collection first
 *
 * Ids are kept, so links between documents (ports -> device, notes -> alert) survive.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { PrismaClient, Prisma } from '@prisma/client';

const file = process.argv[2];
const replace = process.argv.includes('--replace');
if (!file) {
  console.error('usage: node scripts/db-import.mjs <file.json> [--replace]');
  process.exit(2);
}

const dump = JSON.parse(readFileSync(file, 'utf8'), (_k, v) =>
  v && typeof v === 'object' && typeof v.$bigint === 'string' ? BigInt(v.$bigint) : v
);
if (dump.format !== 'netmonitor-export/1') {
  console.error(`${file} is not a NetMonitor export (format ${dump.format ?? 'missing'})`);
  process.exit(2);
}

const prisma = new PrismaClient();
const delegate = name => prisma[name.charAt(0).toLowerCase() + name.slice(1)];

try {
  const users = await prisma.user.count();
  if (users > 0 && !replace) {
    console.error(`The database already has ${users} user(s). Re-run with --replace to empty it and import.`);
    process.exit(1);
  }
  const models = Prisma.dmmf.datamodel.models;
  if (replace) {
    for (const model of models) await delegate(model.name).deleteMany({});
    console.log('[import] emptied every collection');
  }
  for (const model of models) {
    const rows = dump.models[model.name] ?? [];
    // Only fields the current schema still has; relation fields are never in an export
    const known = new Set(model.fields.filter(f => f.kind === 'scalar' || f.kind === 'enum').map(f => f.name));
    const data = rows.map(row => Object.fromEntries(Object.entries(row).filter(([k]) => known.has(k))));
    for (let i = 0; i < data.length; i += 500) await delegate(model.name).createMany({ data: data.slice(i, i + 500) });
    console.log(`[import] ${model.name.padEnd(16)} ${String(data.length).padStart(6)}`);
  }
  console.log('[import] done');
} finally {
  await prisma.$disconnect();
}
