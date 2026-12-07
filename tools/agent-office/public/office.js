// Agent Office front end: desks from /api/agents, live state from /events (SSE).
const W = 960, FLOOR_H = 456;                 // world size (floor starts 104px below the top)
const SPEED = 70;                              // px per second when walking
const MAIN = '__main__';                       // the main Claude conversation (no agent_type)
const MAIN_IDLE_MS = 25_000;                   // main counts as busy this long after its last tool call
const STALE_MS = 15 * 60_000;                  // a subagent silent this long is treated as finished

const PALETTE = [
  ['#3b82f6', '#1e3a8a'], ['#ef4444', '#7f1d1d'], ['#22c55e', '#14532d'], ['#f59e0b', '#78350f'],
  ['#a855f7', '#4c1d95'], ['#06b6d4', '#164e63'], ['#ec4899', '#831843'], ['#84cc16', '#365314'],
  ['#f97316', '#7c2d12'], ['#14b8a6', '#134e4a'],
];
const HAIR = ['#2b1d10', '#5b3a1e', '#111', '#a0522d', '#d6b370', '#3d2b1f'];

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const fmtTime = iso => { const d = new Date(iso); return isNaN(d) ? '--:--' : d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' }); };

const people = new Map();   // key -> person
let assets = [];
let lounge = { x: 40, y: 300, w: 880, h: 140 };
let eventCount = 0;
let replaying = false;

// ------------------------------------------------------------------ build the office
function layout(agentList) {
  const seats = [{ name: MAIN, label: 'Claude (หลัก)', description: 'บทสนทนาหลัก', main: true }, ...agentList];
  const perRow = seats.length <= 8 ? 4 : 5;
  const rows = Math.ceil(seats.length / perRow);
  const rowH = 130;
  const colW = W / perRow;
  const desks = $('desks');
  desks.textContent = '';
  // lounge first: new characters start in it
  const top = 14 + rows * rowH + 10;
  lounge = { x: 40, y: Math.min(top, FLOOR_H - 120), w: W - 80, h: Math.max(100, FLOOR_H - top - 16) };
  Object.assign($('lounge').style, { left: lounge.x + 'px', top: lounge.y + 'px', width: lounge.w + 'px', height: lounge.h + 'px' });

  seats.forEach((s, i) => {
    const r = Math.floor(i / perRow), c = i % perRow;
    const x = Math.round(c * colW + (colW - 150) / 2), y = 14 + r * rowH;
    const d = el('div', 'desk' + (s.main ? ' main' : ''));
    d.style.left = x + 'px'; d.style.top = y + 'px';
    d.title = s.description || '';
    for (const part of ['monitor', 'top', 'keyboard', 'mug', 'chair']) d.append(el('div', part));
    d.append(el('div', 'plate', s.label || s.name));
    if (assets.includes('desk.png')) d.querySelector('.top').style.background = 'url(/assets/desk.png) center/cover';
    desks.append(d);
    const color = PALETTE[i % PALETTE.length];
    makePerson(s.name, s.label || s.name, { desk: d, seat: { x: x + 63, y: y + 58 }, color, hair: HAIR[i % HAIR.length], description: s.description });
  });
}

function makePerson(key, label, opts) {
  const p = {
    key, label, ...opts,
    working: new Set(), lastAt: 0, lastTool: '', visitor: !!opts.visitor,
    x: 0, y: 0, tx: 0, ty: 0, wait: Math.random() * 3,
  };
  const root = el('div', 'person' + (p.visitor ? ' visitor' : ''));
  const sprite = el('div', 'sprite');
  const custom = assets.find(a => a === `${key}.png`) || (assets.includes('character.png') ? 'character.png' : null);
  if (custom) {
    const img = el('img', 'custom'); img.src = '/assets/' + encodeURIComponent(custom); img.alt = '';
    sprite.append(img);
  } else {
    const [shirt, dark] = p.color;
    const parts = [['hair', p.hair], ['head'], ['body', shirt], ['arm l', dark], ['arm r', dark], ['leg l'], ['leg r']];
    for (const [cls, bg] of parts) { const b = el('i', cls); if (bg) b.style.background = bg; sprite.append(b); }
  }
  const tag = el('div', 'tag'); tag.append(el('span', 'st'), document.createTextNode(label));
  p.bubble = el('div', 'bubble');
  root.append(p.bubble, tag, sprite);
  root.title = opts.description || label;
  $('people').append(root);
  p.el = root;
  // start somewhere in the lounge
  const s = randomLoungeSpot(); p.x = p.tx = s.x; p.y = p.ty = s.y;
  place(p);
  people.set(key, p);
  return p;
}

const randomLoungeSpot = () => ({
  x: lounge.x + 10 + Math.random() * (lounge.w - 44),
  y: lounge.y + 10 + Math.random() * (lounge.h - 50),
});

function place(p) {
  p.el.style.left = Math.round(p.x) + 'px';
  p.el.style.top = Math.round(p.y) + 'px';
  p.el.style.zIndex = String(10 + Math.round(p.y));
}

// ------------------------------------------------------------------ state
const isWorking = p => {
  if (p.key === MAIN) return Date.now() - p.lastAt < MAIN_IDLE_MS;
  if (p.working.size && Date.now() - p.lastAt > STALE_MS) p.working.clear();
  return p.working.size > 0;
};

function personFor(ev) {
  if (!ev.agentType) return people.get(MAIN);
  if (people.has(ev.agentType)) return people.get(ev.agentType);
  // Built-in agent types (general-purpose, Explore…) visit without a desk
  const n = [...people.values()].filter(p => p.visitor).length;
  const p = makePerson(ev.agentType, ev.agentType, { color: PALETTE[(n + 5) % PALETTE.length], hair: HAIR[n % HAIR.length], visitor: true, description: 'agent ชั่วคราว' });
  p.seat = { x: W - 70 - (n % 4) * 46, y: lounge.y - 40 };
  return p;
}

function apply(ev) {
  eventCount++;
  const p = personFor(ev);
  if (!p) return;
  const at = Date.parse(ev.ts) || Date.now();
  p.lastAt = Math.max(p.lastAt, at);
  const id = ev.agentId || ev.agentType || 'x';
  if (ev.event === 'SubagentStart') { p.working.add(id); feed(ev, p, '▶ เริ่มงาน'); }
  else if (ev.event === 'SubagentStop') { p.working.delete(id); feed(ev, p, '■ เสร็จงาน'); }
  else if (ev.event === 'PreToolUse') {
    if (p.key !== MAIN && !p.working.size) p.working.add(id); // page opened mid-run
    p.lastTool = [ev.tool, ev.detail].filter(Boolean).join(' · ');
    feed(ev, p, p.lastTool);
  }
}

// ------------------------------------------------------------------ feed (chat area)
function feed(ev, p, text) {
  const f = $('feed');
  const stick = f.scrollTop + f.clientHeight >= f.scrollHeight - 30;
  const row = el('div', 'row');
  const who = el('span', 'who', p.label);
  who.style.color = p.color?.[0] || '#fff';
  row.append(el('span', 't', fmtTime(ev.ts)), who, el('span', 'what', text));
  f.append(row);
  while (f.childElementCount > 400) f.firstElementChild.remove();
  if (stick || replaying) f.scrollTop = f.scrollHeight;
}

function sysLine(text) {
  const row = el('div', 'row'); row.append(el('span', 't', fmtTime(new Date().toISOString())), el('span', 'sys', text));
  $('feed').append(row); $('feed').scrollTop = $('feed').scrollHeight;
}

// ------------------------------------------------------------------ animation loop
let last = performance.now();
function tick(now) {
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  let busy = 0;
  for (const p of people.values()) {
    const working = isWorking(p);
    if (working) busy++;
    if (p.visitor && !working && Date.now() - p.lastAt > 8000) { p.el.remove(); people.delete(p.key); continue; }

    if (working && p.seat) { p.tx = p.seat.x; p.ty = p.seat.y; }
    else if (!working) {
      const atTarget = Math.hypot(p.tx - p.x, p.ty - p.y) < 2;
      if (atTarget || (p.seat && p.tx === p.seat.x && p.ty === p.seat.y)) {
        p.wait -= dt;
        if (p.wait <= 0) { const s = randomLoungeSpot(); p.tx = s.x; p.ty = s.y; p.wait = 2 + Math.random() * 5; }
      }
    }
    const dx = p.tx - p.x, dy = p.ty - p.y, dist = Math.hypot(dx, dy);
    const moving = dist > 1.5;
    if (moving) {
      const step = Math.min(dist, SPEED * dt);
      p.x += (dx / dist) * step; p.y += (dy / dist) * step;
      p.el.classList.toggle('flip', dx < -0.5);
      place(p);
    }
    const seated = working && !moving;
    p.el.classList.toggle('walking', moving);
    p.el.classList.toggle('typing', seated);
    p.el.classList.toggle('working', working);
    p.desk?.classList.toggle('on', seated);
    p.bubble.textContent = p.lastTool;
    p.bubble.classList.toggle('show', seated && !!p.lastTool);
  }
  $('stats').textContent = `ทำงานอยู่ ${busy} · ทั้งหมด ${people.size} · เหตุการณ์ ${eventCount}`;
  requestAnimationFrame(tick);
}

// ------------------------------------------------------------------ fit to window
function fit() {
  const wrap = $('stage-wrap');
  const s = Math.min((wrap.clientWidth - 16) / 960, (wrap.clientHeight - 16) / 560, 2);
  $('stage').style.transform = `scale(${Math.max(0.3, s)})`;
}
addEventListener('resize', fit);
setInterval(() => { $('clock').textContent = new Date().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }); }, 1000);

// ------------------------------------------------------------------ start
async function start() {
  try { assets = await (await fetch('/api/assets')).json(); } catch { assets = []; }
  if (assets.includes('floor.png')) $('floor').style.background = 'url(/assets/floor.png) 0 0 / 64px 64px';
  let agents = [];
  try { agents = await (await fetch('/api/agents')).json(); } catch { /* server down: empty office */ }
  layout(agents);
  fit();
  sysLine(agents.length ? `โหลด ${agents.length} agent จาก .claude/agents/` : 'ไม่พบ agent ใน .claude/agents/');

  const es = new EventSource('/events');
  es.addEventListener('backlog', e => {
    replaying = true;
    for (const ev of JSON.parse(e.data)) apply(ev);
    replaying = false;
    // characters that are mid-task should already be in their seat
    for (const p of people.values()) if (isWorking(p) && p.seat) { p.x = p.tx = p.seat.x; p.y = p.ty = p.seat.y; place(p); }
  });
  es.addEventListener('activity', e => apply(JSON.parse(e.data)));
  es.onopen = () => { $('conn-dot').classList.add('live'); };
  es.onerror = () => { $('conn-dot').classList.remove('live'); };
  requestAnimationFrame(tick);
}
start();
