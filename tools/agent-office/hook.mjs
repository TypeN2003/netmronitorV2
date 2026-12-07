#!/usr/bin/env node
// Claude Code hook -> one line in .claude/activity.jsonl
//
// Wired in .claude/settings.json for SubagentStart, SubagentStop and PreToolUse.
// It must never get in the way of Claude: it always exits 0, prints nothing,
// and gives up quietly on bad input. Only short summaries are logged
// (tool name, a file name or the first 80 chars of a command), never file contents.
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024; // rotate the log past 5 MB

const read = () =>
  new Promise(resolve => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { data += c; if (data.length > 1_000_000) process.stdin.destroy(); });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
    setTimeout(() => resolve(data), 2000);
  });

const clip = (s, n = 80) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** What the tool is working on, in a few words. */
const summarize = (tool, input = {}) => {
  if (!input || typeof input !== 'object') return '';
  if (input.file_path) return path.basename(String(input.file_path));
  if (input.notebook_path) return path.basename(String(input.notebook_path));
  if (tool === 'Bash' || tool === 'PowerShell') return clip(input.description || input.command);
  if (input.pattern) return clip(input.pattern, 40);
  if (input.description) return clip(input.description);
  if (input.url) { try { return new URL(input.url).host; } catch { return ''; } }
  return '';
};

try {
  const raw = await read();
  const h = JSON.parse(raw || '{}');
  const event = h.hook_event_name || process.argv[2] || 'Unknown';
  const root = process.env.CLAUDE_PROJECT_DIR || h.cwd || process.cwd();
  const file = path.join(root, '.claude', 'activity.jsonl');

  const line = {
    ts: new Date().toISOString(),
    event,
    session: String(h.session_id || '').slice(0, 8),
    // Inside a subagent these say which one; absent = the main conversation
    agentId: h.agent_id || null,
    agentType: h.agent_type || h.subagent_type || null,
    tool: h.tool_name || null,
    detail: event === 'PreToolUse' ? summarize(h.tool_name, h.tool_input) : '',
  };

  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1');
  } catch { /* no file yet */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(line) + '\n');
} catch {
  // never block Claude
}
process.exit(0);
