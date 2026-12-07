#!/usr/bin/env node
// Agent Office: a tiny local server that turns .claude/activity.jsonl into a live pixel office.
//
//   node tools/agent-office/server.mjs        ->  http://127.0.0.1:8782
//
// No dependencies. Listens on 127.0.0.1 only (the log names files and commands).
// GET /              the office page
// GET /api/agents    agents found in .claude/agents/*.md (name + description)
// GET /api/assets    image files in assets/ (the page uses them when present)
// GET /events        Server-Sent Events: the last events, then every new line as it is written
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.CLAUDE_PROJECT_DIR || path.join(HERE, '..', '..'));
const LOG = path.join(ROOT, '.claude', 'activity.jsonl');
const AGENTS_DIR = path.join(ROOT, '.claude', 'agents');
const PUBLIC = path.join(HERE, 'public');
const ASSETS = path.join(HERE, 'assets');
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 8782);
const BACKLOG = 200; // events replayed to a page that just connected

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

/** Reads `name:` and `description:` from each agent file's frontmatter. */
const listAgents = () => {
  let files = [];
  try { files = fs.readdirSync(AGENTS_DIR).filter(f => f.endsWith('.md')).sort(); } catch { return []; }
  return files.map(f => {
    const text = fs.readFileSync(path.join(AGENTS_DIR, f), 'utf8');
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
    const field = k => new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(fm)?.[1]?.trim() ?? '';
    return { name: field('name') || f.replace(/\.md$/, ''), description: field('description') };
  });
};

const listAssets = () => {
  try { return fs.readdirSync(ASSETS).filter(f => TYPES[path.extname(f).toLowerCase()]?.startsWith('image/')); }
  catch { return []; }
};

const parseLines = text =>
  text.split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });

// ---- tail the log: one watcher for every connected page
const clients = new Set();
let offset = 0;
let partial = '';
try { offset = fs.statSync(LOG).size; } catch { offset = 0; }

const pump = () => {
  let size;
  try { size = fs.statSync(LOG).size; } catch { return; }
  if (size < offset) { offset = 0; partial = ''; } // rotated or truncated
  if (size === offset) return;
  const fd = fs.openSync(LOG, 'r');
  const buf = Buffer.alloc(size - offset);
  fs.readSync(fd, buf, 0, buf.length, offset);
  fs.closeSync(fd);
  offset = size;
  const text = partial + buf.toString('utf8');
  const cut = text.lastIndexOf('\n');
  partial = text.slice(cut + 1);
  for (const ev of parseLines(text.slice(0, cut + 1))) {
    const msg = `event: activity\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const res of clients) res.write(msg);
  }
};
setInterval(pump, 400); // polling works the same on Windows, macOS and Linux
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000);

const backlog = () => {
  try { return parseLines(fs.readFileSync(LOG, 'utf8')).slice(-BACKLOG); } catch { return []; }
};

/** Serves a file only if it resolves inside `dir` (no ../ escapes). */
const sendFile = (res, dir, rel) => {
  const file = path.resolve(dir, '.' + path.posix.normalize('/' + rel));
  if (!file.startsWith(dir + path.sep) && file !== dir) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
};

const json = (res, body) => {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(body));
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  if (req.method !== 'GET') { res.writeHead(405).end(); return; }

  if (url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: backlog\ndata: ${JSON.stringify(backlog())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/api/agents') return json(res, listAgents());
  if (url.pathname === '/api/assets') return json(res, listAssets());
  if (url.pathname.startsWith('/assets/')) return sendFile(res, ASSETS, decodeURIComponent(url.pathname.slice(8)));
  return sendFile(res, PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1)));
});

server.listen(PORT, HOST, () => {
  console.log(`Agent Office: http://${HOST}:${PORT}`);
  console.log(`  log:    ${LOG}`);
  console.log(`  agents: ${listAgents().map(a => a.name).join(', ') || '(none in .claude/agents)'}`);
});
