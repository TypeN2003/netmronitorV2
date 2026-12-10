/**
 * One-off move of an old NetMonitor SQLite database (V2 before the switch to MongoDB)
 * into the MongoDB database in DATABASE_URL.
 *
 *   cd server
 *   node scripts/sqlite-to-mongo.mjs prisma/netmonitor.db            # refuses if MongoDB already has users
 *   node scripts/sqlite-to-mongo.mjs prisma/netmonitor.db --replace  # wipes the MongoDB collections first
 *
 * Every table maps to the model of the same name. Column types come from the Prisma
 * schema itself (SQLite stores booleans as 0/1 and big counters as integers), so a model
 * added later is copied without touching this script. Port and TelemetrySample ids were
 * SQLite autoincrement numbers; MongoDB gives them new ObjectIds (nothing refers to them).
 *
 * Needs Node 22.13+ (node:sqlite). The SQLite file is only read, never changed.
 */
import 'dotenv/config';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PrismaClient, Prisma } from '@prisma/client';

const file = process.argv[2];
const replace = process.argv.includes('--replace');
if (!file || !existsSync(file)) {
  console.error('usage: node scripts/sqlite-to-mongo.mjs <path/to/netmonitor.db> [--replace]');
  process.exit(2);
}
if (!/^mongodb(\+srv)?:\/\//.test(process.env.DATABASE_URL ?? '')) {
  console.error('DATABASE_URL must point at MongoDB (mongodb://...). Check server/.env');
  process.exit(2);
}

const sqlite = new DatabaseSync(file, { readOnly: true });
const prisma = new PrismaClient();
const delegate = name => prisma[name.charAt(0).toLowerCase() + name.slice(1)];

const tables = new Set(
  sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name)
);

const convert = (field, value) => {
  if (value === null || value === undefined) return null;
  switch (field.type) {
    case 'Boolean':
      return Boolean(Number(value));
    case 'Int':
      return Number(value);
    case 'Float':
      return Number(value);
    case 'BigInt':
      return BigInt(value);
    default:
      return typeof value === 'bigint' ? String(value) : value;
  }
};

try {
  const existingUsers = await prisma.user.count();
  if (existingUsers > 0 && !replace) {
    console.error(`MongoDB already has ${existingUsers} user(s). Re-run with --replace to wipe it and copy again.`);
    process.exit(1);
  }

  const models = Prisma.dmmf.datamodel.models;
  if (replace) {
    for (const model of models) await delegate(model.name).deleteMany({});
    console.log('[import] emptied every collection');
  }

  for (const model of models) {
    if (!tables.has(model.name)) {
      console.log(`[import] ${model.name.padEnd(16)} no table in the SQLite file, skipped`);
      continue;
    }
    const scalars = model.fields.filter(f => f.kind === 'scalar' || f.kind === 'enum');
    const columns = new Set(sqlite.prepare(`PRAGMA table_info("${model.name}")`).all().map(c => c.name));
    const generatedId = scalars.find(f => f.isId && f.hasDefaultValue && f.default?.name === 'auto');

    const stmt = sqlite.prepare(`SELECT * FROM "${model.name}"`);
    stmt.setReadBigInts(true);
    const rows = stmt.all();

    const docs = rows.map(row => {
      const doc = {};
      for (const field of scalars) {
        if (field === generatedId) continue; // old autoincrement number -> new ObjectId
        if (!columns.has(field.name)) continue; // column added after this file was made: schema default applies
        const value = convert(field, row[field.name]);
        if (value !== null || !field.isRequired) doc[field.name] = value;
      }
      return doc;
    });

    for (let i = 0; i < docs.length; i += 500) {
      await delegate(model.name).createMany({ data: docs.slice(i, i + 500) });
    }
    console.log(`[import] ${model.name.padEnd(16)} ${String(docs.length).padStart(6)} row(s)`);
  }
  console.log('[import] done');
} finally {
  sqlite.close();
  await prisma.$disconnect();
}
